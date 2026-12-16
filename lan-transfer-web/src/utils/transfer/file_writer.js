import { WRITE_FLUSH_BYTES, formatBytes, sanitizeFileName, sanitizeRelativePath } from "./protocol.js";

export const BLOB_SAFE_LIMIT_BYTES = 200 * 1024 * 1024;
const OPFS_DOWNLOAD_GRACE_MS = 120000;
const OPFS_STALE_FILE_MS = 30 * 60 * 1000;

/**
 * 页面级 Blob 内存预算管理器：
 * 将并发 Blob 接收缓冲区与已完成保留的预览/重下 Blob 纳入同一预算，
 * 严格保证页面持有总内存小于 200 MiB。
 */
export class MemoryBudget {
  constructor(limitBytes = BLOB_SAFE_LIMIT_BYTES) {
    this.limitBytes = limitBytes;
    this.allocations = new Map();
  }

  getUsedBytes() {
    let total = 0;
    for (const bytes of this.allocations.values()) {
      total += bytes;
    }
    return total;
  }

  canAllocate(bytes) {
    const size = Math.max(0, Number(bytes) || 0);
    return this.getUsedBytes() + size < this.limitBytes;
  }

  addBytes(ownerId, deltaBytes) {
    const delta = Math.max(0, Number(deltaBytes) || 0);
    const currentTotal = this.getUsedBytes();
    if (currentTotal + delta >= this.limitBytes) {
      throw new Error(
        `页面内存预算不足（上限 200 MiB，当前已占用 ${formatBytes(currentTotal)}），请清理已完成任务或改用支持磁盘直写的浏览器`
      );
    }
    const prev = this.allocations.get(ownerId) || 0;
    this.allocations.set(ownerId, prev + delta);
  }

  transferOwner(fromOwnerId, toOwnerId) {
    const bytes = this.allocations.get(fromOwnerId) || 0;
    this.allocations.delete(fromOwnerId);
    if (bytes > 0) {
      this.allocations.set(toOwnerId, bytes);
    }
  }

  release(ownerId) {
    this.allocations.delete(ownerId);
  }

  clear() {
    this.allocations.clear();
  }
}

export const pageMemoryBudget = new MemoryBudget(BLOB_SAFE_LIMIT_BYTES);

// 同一物理目录在页面内并发任务间的活跃路径预约表与分配互斥锁
const activeDirReservations = new Set();
let directoryAllocationTail = Promise.resolve();

function runWithDirectoryAllocationLock(taskFn) {
  const next = directoryAllocationTail.then(taskFn, taskFn);
  directoryAllocationTail = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

async function isSameDirectoryHandle(handleA, handleB) {
  if (handleA === handleB) return true;
  if (handleA && typeof handleA.isSameEntry === "function") {
    try {
      return Boolean(await handleA.isSameEntry(handleB));
    } catch {
      return false;
    }
  }
  return false;
}

async function isFileReservedInParentDirectory(parentDirHandle, fileNameKey) {
  for (const item of activeDirReservations) {
    if (item.fileNameKey !== fileNameKey) continue;
    if (await isSameDirectoryHandle(parentDirHandle, item.parentDirHandle)) {
      return true;
    }
  }
  return false;
}

export function splitFileNameParts(fileName) {
  const safe = sanitizeFileName(fileName);
  const dotIdx = safe.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < safe.length - 1) {
    return {
      stem: safe.slice(0, dotIdx),
      ext: safe.slice(dotIdx),
    };
  }
  return { stem: safe, ext: "" };
}

export function buildNumberedFileName(fileName, counter) {
  const { stem, ext } = splitFileNameParts(fileName);
  const suffix = ` (${counter})`;
  const maxStemLen = Math.max(1, 200 - suffix.length - ext.length);
  return `${stem.slice(0, maxStemLen)}${suffix}${ext}`;
}

export function resolveBatchUniqueName(rawName, batchReserved) {
  const baseName = sanitizeFileName(rawName);
  if (!batchReserved) {
    return { savedName: baseName, renamed: false };
  }
  for (let counter = 0; counter < 10000; counter += 1) {
    const candidate = counter === 0 ? baseName : buildNumberedFileName(baseName, counter);
    const key = candidate.toLowerCase();
    if (!batchReserved.has(key)) {
      batchReserved.add(key);
      return { savedName: candidate, renamed: counter > 0 };
    }
  }
  throw new Error(`无法为文件 "${baseName}" 生成不冲突的保存名`);
}

async function entryExistsAsFile(dirHandle, name) {
  try {
    await dirHandle.getFileHandle(name, { create: false });
    return true;
  } catch (err) {
    if (err && (err.name === "NotFoundError" || err.name === "TypeMismatchError")) {
      return false;
    }
    throw err;
  }
}

async function entryExistsAsDirectory(dirHandle, name) {
  try {
    await dirHandle.getDirectoryHandle(name, { create: false });
    return true;
  } catch (err) {
    if (err && (err.name === "NotFoundError" || err.name === "TypeMismatchError")) {
      return false;
    }
    throw err;
  }
}

function normalizeRelativeParts(relativePath, fallbackName) {
  const cleanRel = sanitizeRelativePath(relativePath);
  if (cleanRel) {
    return cleanRel.split("/").map((seg) => sanitizeFileName(seg));
  }
  return [sanitizeFileName(fallbackName)];
}

/**
 * 预检目标目录是否存在不可自动重命名解决的路径冲突（如中间路径存在同名文件、目标位置存在同名文件夹）
 */
export async function validateDirectoryTarget(rootDirHandle, filesMeta) {
  if (!rootDirHandle) return;
  for (const meta of filesMeta) {
    const parts = normalizeRelativeParts(meta.relative_path, meta.name);
    let currentDir = rootDirHandle;
    let builtPrefix = "";
    let missingIntermediate = false;

    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i];
      builtPrefix = builtPrefix ? `${builtPrefix}/${seg}` : seg;
      if (await entryExistsAsFile(currentDir, seg)) {
        throw new Error(`路径冲突：目标目录中已存在同名文件 "${builtPrefix}"，无法创建同名文件夹，请重新选择保存目录`);
      }
      if (await entryExistsAsDirectory(currentDir, seg)) {
        currentDir = await currentDir.getDirectoryHandle(seg, { create: false });
      } else {
        missingIntermediate = true;
        break;
      }
    }

    if (!missingIntermediate) {
      const leafName = parts[parts.length - 1];
      const leafPath = builtPrefix ? `${builtPrefix}/${leafName}` : leafName;
      if (await entryExistsAsDirectory(currentDir, leafName)) {
        throw new Error(`路径冲突：目标目录中已存在同名文件夹 "${leafPath}"，请重新选择保存目录`);
      }
    }
  }
}

/**
 * 解析并预约目录写入目标句柄：
 * - 默认 conflictPolicy="keep-both"：检测已有文件、同批文件及本页并发任务重名，生成 `报告 (1).pdf`
 * - conflictPolicy="overwrite"：仅在接收方明确选择替换时覆盖磁盘已有文件；同批/并发重名仍保护不互踩
 * - 遇到同名目录等无法处理的冲突时抛出含具体路径的错误
 */
export async function resolveNestedFileHandle(
  rootDirHandle,
  relativePath,
  fallbackName,
  { conflictPolicy = "keep-both", batchReserved = null } = {}
) {
  return runWithDirectoryAllocationLock(async () => {
    const parts = normalizeRelativeParts(relativePath, fallbackName);
    let currentDir = rootDirHandle;
    let dirPrefix = "";

    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i];
      dirPrefix = dirPrefix ? `${dirPrefix}/${seg}` : seg;
      if (await entryExistsAsFile(currentDir, seg)) {
        throw new Error(`路径冲突：目标目录中已存在同名文件 "${dirPrefix}"，无法创建文件夹，请重新选择保存目录`);
      }
      try {
        currentDir = await currentDir.getDirectoryHandle(seg, { create: true });
      } catch (err) {
        if (err && err.name === "TypeMismatchError") {
          throw new Error(`路径冲突：目标目录中已存在同名文件 "${dirPrefix}"，请重新选择保存目录`);
        }
        throw err;
      }
    }

    const baseFileName = parts[parts.length - 1];
    const baseRelPath = dirPrefix ? `${dirPrefix}/${baseFileName}` : baseFileName;
    if (await entryExistsAsDirectory(currentDir, baseFileName)) {
      throw new Error(`路径冲突：目标目录中已存在同名文件夹 "${baseRelPath}"，请重新选择保存目录`);
    }

    const allowOverwriteExisting = conflictPolicy === "overwrite";

    for (let counter = 0; counter < 10000; counter += 1) {
      const candidateName = counter === 0 ? baseFileName : buildNumberedFileName(baseFileName, counter);
      const candidateRelPath = dirPrefix ? `${dirPrefix}/${candidateName}` : candidateName;
      const batchKey = candidateRelPath.toLowerCase();
      const fileNameKey = candidateName.toLowerCase();

      // 活跃写入预约按「最终父目录句柄 + 规范化文件名」判定，覆盖父目录/子目录并发指向同一物理文件的竞争
      const reservedByConcurrent = await isFileReservedInParentDirectory(currentDir, fileNameKey);
      const reservedByBatch = Boolean(batchReserved && batchReserved.has(batchKey));
      if (reservedByConcurrent || reservedByBatch) {
        continue;
      }

      if (counter > 0 && (await entryExistsAsDirectory(currentDir, candidateName))) {
        continue;
      }

      if (!allowOverwriteExisting || counter > 0) {
        if (await entryExistsAsFile(currentDir, candidateName)) {
          continue;
        }
      }

      const reservation = { parentDirHandle: currentDir, fileNameKey };
      activeDirReservations.add(reservation);
      if (batchReserved) {
        batchReserved.add(batchKey);
      }

      let released = false;
      const releaseReservation = () => {
        if (released) return;
        released = true;
        activeDirReservations.delete(reservation);
      };

      try {
        const fileHandle = await currentDir.getFileHandle(candidateName, { create: true });
        return {
          fileHandle,
          savedName: candidateName,
          savedRelativePath: candidateRelPath,
          renamed: candidateName !== baseFileName,
          releaseReservation,
        };
      } catch (err) {
        releaseReservation();
        if (batchReserved) {
          batchReserved.delete(batchKey);
        }
        if (err && err.name === "TypeMismatchError") {
          throw new Error(`路径冲突：目标位置 "${candidateRelPath}" 存在同名文件夹，请重新选择保存目录`);
        }
        throw err;
      }
    }

    throw new Error(`无法为 "${baseRelPath}" 分配不冲突的保存路径`);
  });
}

export function isMobileClient() {
  if (typeof window === "undefined" || typeof navigator === "undefined") {
    return false;
  }
  const uaMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || "");
  const uaDataMobile = Boolean(navigator.userAgentData && navigator.userAgentData.mobile);
  // 手机浏览器即使切到“桌面版网站”，主指针依然是 coarse（触屏）
  const coarsePointer = Boolean(window.matchMedia && window.matchMedia("(pointer: coarse)").matches);
  return uaMobile || uaDataMobile || coarsePointer;
}

export function getStorageCapability() {
  const isMobile = isMobileClient();
  const isWeChat = typeof navigator !== "undefined" && /MicroMessenger/i.test(navigator.userAgent || "");
  const hasFsAccess =
    !isMobile &&
    !isWeChat &&
    typeof window !== "undefined" &&
    window.isSecureContext &&
    typeof window.showDirectoryPicker === "function";
  const hasOpfs =
    !isWeChat &&
    typeof navigator !== "undefined" &&
    Boolean(navigator.storage) &&
    typeof navigator.storage.getDirectory === "function";
  return {
    isMobile,
    isWeChat,
    isSecureContext: typeof window !== "undefined" ? Boolean(window.isSecureContext) : false,
    hasFsAccess,
    hasOpfs,
    blobSafeLimitBytes: BLOB_SAFE_LIMIT_BYTES,
  };
}

/**
 * 实测 OPFS 是否真正支持创建可写流（部分移动端或无痕模式虽然暴露 getDirectory，但 createWritable 不可用）
 */
export async function probeOpfsWritable(storageOverride = null) {
  const storage = storageOverride || (typeof navigator !== "undefined" ? navigator.storage : null);
  if (!storage || typeof storage.getDirectory !== "function") {
    return false;
  }
  const probeName = `.lan-probe-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`;
  let opfsRoot = null;
  try {
    opfsRoot = await storage.getDirectory();
    const handle = await opfsRoot.getFileHandle(probeName, { create: true });
    if (typeof handle.createWritable !== "function") {
      await opfsRoot.removeEntry(probeName).catch(() => {});
      return false;
    }
    const writable = await handle.createWritable();
    await writable.close();
    await opfsRoot.removeEntry(probeName).catch(() => {});
    return true;
  } catch {
    if (opfsRoot) {
      await opfsRoot.removeEntry(probeName).catch(() => {});
    }
    return false;
  }
}

/**
 * 清理此前页面异常关闭遗留的过期 OPFS 临时文件（仅清理超过 30 分钟的旧分片，避免误删同浏览器其他页签）
 */
export async function cleanupStaleOpfsTempFiles() {
  const cap = getStorageCapability();
  if (!cap.hasOpfs) return;
  try {
    const opfsRoot = await navigator.storage.getDirectory();
    if (typeof opfsRoot.entries !== "function") return;
    const now = Date.now();
    for await (const [name, handle] of opfsRoot.entries()) {
      if (!name.startsWith("lan-") || !name.endsWith(".part") || handle.kind !== "file") {
        continue;
      }
      const match = /^lan-(\d+)-/.exec(name);
      const ts = match ? Number(match[1]) : 0;
      if (ts > 0 && now - ts > OPFS_STALE_FILE_MS) {
        await opfsRoot.removeEntry(name).catch(() => {});
      }
    }
  } catch {
    // 忽略不支持目录遍历的浏览器
  }
}

/**
 * 在确认接收前选定可用写入方式并校验 200 MiB 内存边界（P2P 与中继复用同一规则）
 */
export async function resolveReceiveStoragePlan({
  filesMeta,
  saveTarget = null,
  memoryBudget = pageMemoryBudget,
  capability = getStorageCapability(),
  probeOpfs = probeOpfsWritable,
}) {
  const list = Array.isArray(filesMeta) ? filesMeta : [];
  const totalBytes = list.reduce((sum, item) => sum + Math.max(0, Number(item.size) || 0), 0);

  if (saveTarget && saveTarget.handle) {
    if (saveTarget.kind === "directory") {
      await validateDirectoryTarget(saveTarget.handle, list);
    }
    return {
      allowed: true,
      tier: "fs-access",
      totalBytes,
      reason: "",
    };
  }

  if (capability.hasOpfs) {
    const opfsWritable = await probeOpfs();
    if (opfsWritable) {
      return {
        allowed: true,
        tier: "opfs",
        totalBytes,
        reason: "",
      };
    }
  }

  // 两者都不可用时，仅允许严格小于 200 MiB 且未超出当前页面总预算的接收进入 Blob 路径
  const oversizedFile = list.find((item) => (Number(item.size) || 0) >= BLOB_SAFE_LIMIT_BYTES);
  if (oversizedFile || totalBytes >= BLOB_SAFE_LIMIT_BYTES) {
    return {
      allowed: false,
      tier: "blob",
      totalBytes,
      reason:
        "当前浏览器不支持本地磁盘直写或 OPFS，仅支持接收小于 200 MiB 的文件。请改用内网 HTTPS 下的 Chrome / Edge 浏览器再接收大文件。",
    };
  }

  if (!memoryBudget.canAllocate(totalBytes)) {
    return {
      allowed: false,
      tier: "blob",
      totalBytes,
      reason: `当前页面内存预算不足（上限 200 MiB，已占用 ${formatBytes(memoryBudget.getUsedBytes())}），请先清理已完成任务或改用支持磁盘直写的浏览器。`,
    };
  }

  return {
    allowed: true,
    tier: "blob",
    totalBytes,
    reason: "",
  };
}

/**
 * 在桌面端用户点击“选择保存目录并接收”手势上下文中调用，申请本地磁盘直写目录句柄（Tier 1）：
 * 单文件与多文件/文件夹统一走目录选择器，避免 Chromium showSaveFilePicker 在选址确认瞬间
 * 提前建出 0 字节文件或截断同名旧文件（发送方在选址期间取消时也能保证磁盘零副作用）；
 * 目标文件仅在 accept 生效并收到有效 file-start / relay:ready 后再创建（零字节文件同流程）。
 */
export async function pickSaveTarget() {
  const cap = getStorageCapability();
  if (!cap.hasFsAccess) {
    return null;
  }

  try {
    const dirHandle = await window.showDirectoryPicker({ mode: "readwrite" });
    return { kind: "directory", handle: dirHandle };
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error("CANCELLED_BY_USER");
    }
    return null;
  }
}

export function triggerBrowserDownload(blobOrFile, fileName) {
  if (typeof document === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    return;
  }
  const url = URL.createObjectURL(blobOrFile);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = sanitizeFileName(fileName);
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/**
 * 合并写缓冲封装：每攒满 4MB 再做一次底层磁盘 IPC 写入，
 * 同时支持断点续传前显式 flush 并报告已成功落盘字节数。
 */
function createCoalescingWriter({
  tier,
  writable,
  savedName,
  savedRelativePath,
  renamed = false,
  onAfterClose,
  onAfterAbort,
}) {
  const pending = [];
  let pendingBytes = 0;
  let flushedBytes = 0;
  let usable = true;
  let closed = false;

  async function flush() {
    if (!usable) {
      throw new Error("写入句柄已失效");
    }
    if (pendingBytes === 0) return;
    let chunkToWrite;
    if (pending.length === 1) {
      chunkToWrite = pending[0];
    } else {
      chunkToWrite = new Uint8Array(pendingBytes);
      let offset = 0;
      for (const piece of pending) {
        chunkToWrite.set(piece, offset);
        offset += piece.byteLength;
      }
    }
    const writingBytes = pendingBytes;
    pending.length = 0;
    pendingBytes = 0;
    try {
      await writable.write(chunkToWrite);
      flushedBytes += writingBytes;
    } catch (err) {
      usable = false;
      throw err;
    }
  }

  return {
    tier,
    savedName,
    savedRelativePath,
    renamed,
    getWrittenBytes() {
      return flushedBytes + pendingBytes;
    },
    getFlushedBytes() {
      return flushedBytes;
    },
    isUsable() {
      return usable && !closed;
    },
    flush,
    async write(uint8Array) {
      if (!usable || closed) {
        throw new Error("写入句柄已关闭或失效");
      }
      if (!uint8Array || uint8Array.byteLength === 0) return;
      // 拷贝分片切片，避免底层缓冲区复用污染
      pending.push(new Uint8Array(uint8Array));
      pendingBytes += uint8Array.byteLength;
      if (pendingBytes >= WRITE_FLUSH_BYTES) {
        await flush();
      }
    },
    async close() {
      if (closed) return;
      try {
        await flush();
        await writable.close();
        closed = true;
        if (typeof onAfterClose === "function") {
          await onAfterClose();
        }
      } catch (err) {
        usable = false;
        closed = true;
        pending.length = 0;
        pendingBytes = 0;
        await writable.abort().catch(() => {});
        if (typeof onAfterAbort === "function") {
          await onAfterAbort();
        }
        throw err;
      }
    },
    async abort() {
      if (closed) return;
      closed = true;
      usable = false;
      pending.length = 0;
      pendingBytes = 0;
      await writable.abort().catch(() => {});
      if (typeof onAfterAbort === "function") {
        await onAfterAbort();
      }
    },
  };
}

/**
 * 创建分级流式落盘写入器：
 * Tier 1: File System Access API（桌面端直写磁盘 + 目录冲突默认重命名保留两份 + 4MB 合并写缓冲）
 * Tier 2: OPFS（浏览器沙箱流式写盘 + 直接用磁盘 File 触发下载与预览，不整份读入内存）
 * Tier 3: Blob 内存兜底（严格限制单文件与页面总预算 < 200 MiB）
 */
export async function createFileWriter({
  fileMeta,
  target = null,
  conflictPolicy = "keep-both",
  batchReserved = null,
  sessionId,
  fileIndex,
  onFileReady,
  preferredTier = null,
  memoryBudget = pageMemoryBudget,
  opfsRootOverride = null,
  downloadGraceMs = OPFS_DOWNLOAD_GRACE_MS,
}) {
  const safeName = sanitizeFileName(fileMeta.name);
  const mimeType = fileMeta.mime || "application/octet-stream";

  // Tier 1: File System Access API
  if (target && target.handle) {
    if (target.kind === "directory") {
      const resolved = await resolveNestedFileHandle(target.handle, fileMeta.relative_path, safeName, {
        conflictPolicy,
        batchReserved,
      });
      let writable;
      try {
        writable = await resolved.fileHandle.createWritable();
      } catch (err) {
        resolved.releaseReservation();
        throw err;
      }
      return createCoalescingWriter({
        tier: "fs-access",
        writable,
        savedName: resolved.savedName,
        savedRelativePath: resolved.savedRelativePath,
        renamed: resolved.renamed,
        onAfterClose: async () => {
          resolved.releaseReservation();
        },
        onAfterAbort: async () => {
          resolved.releaseReservation();
        },
      });
    }

    const writable = await target.handle.createWritable();
    const chosenName = target.handle.name ? sanitizeFileName(target.handle.name) : safeName;
    return createCoalescingWriter({
      tier: "fs-access",
      writable,
      savedName: chosenName,
      savedRelativePath: chosenName,
      renamed: chosenName !== safeName,
    });
  }

  // Tier 2: OPFS（避免为预览/下载再读一份完整 arrayBuffer 到内存）
  const allowOpfs = preferredTier
    ? preferredTier === "opfs"
    : Boolean(opfsRootOverride) || getStorageCapability().hasOpfs;
  if (allowOpfs) {
    let opfsRoot = opfsRootOverride;
    let tempName = "";
    try {
      if (!opfsRoot) {
        opfsRoot = await navigator.storage.getDirectory();
      }
      const { savedName, renamed } = resolveBatchUniqueName(safeName, batchReserved);
      tempName = `lan-${Date.now()}-${sessionId}-${fileIndex}.part`;
      const tempHandle = await opfsRoot.getFileHandle(tempName, { create: true });
      if (typeof tempHandle.createWritable === "function") {
        const writable = await tempHandle.createWritable();
        let disposed = false;
        let cleanupTimer = null;
        let downloadTriggeredAt = 0;

        const removeOpfsTemp = () => {
          if (opfsRoot && tempName) {
            opfsRoot.removeEntry(tempName).catch(() => {});
          }
        };

        const dispose = () => {
          if (disposed) return;
          disposed = true;
          const elapsed = downloadTriggeredAt > 0 ? Date.now() - downloadTriggeredAt : downloadGraceMs;
          const remaining = Math.max(0, downloadGraceMs - elapsed);
          if (remaining === 0) {
            removeOpfsTemp();
          } else {
            cleanupTimer = setTimeout(() => {
              cleanupTimer = null;
              removeOpfsTemp();
            }, remaining);
          }
        };

        return createCoalescingWriter({
          tier: "opfs",
          writable,
          savedName,
          savedRelativePath: savedName,
          renamed,
          onAfterClose: async () => {
            const savedFile = await tempHandle.getFile();
            // 直接基于 OPFS 磁盘 File 触发下载与按需预览，不将整文件拷贝进内存
            downloadTriggeredAt = Date.now();
            triggerBrowserDownload(savedFile, savedName);
            if (typeof onFileReady === "function") {
              onFileReady({
                name: savedName,
                savedRelativePath: savedName,
                renamed,
                mime: mimeType,
                size: savedFile.size,
                blob: savedFile,
                tier: "opfs",
                markDownloaded: () => {
                  downloadTriggeredAt = Date.now();
                },
                dispose,
              });
            } else {
              dispose();
            }
          },
          onAfterAbort: async () => {
            if (cleanupTimer) {
              clearTimeout(cleanupTimer);
              cleanupTimer = null;
            }
            removeOpfsTemp();
          },
        });
      }
      await opfsRoot.removeEntry(tempName).catch(() => {});
    } catch (err) {
      if (opfsRoot && tempName) {
        await opfsRoot.removeEntry(tempName).catch(() => {});
      }
      if (preferredTier === "opfs") {
        throw new Error(`OPFS 磁盘缓存写入失败：${err.message || "未知错误"}`);
      }
      // 未强制锁定 OPFS 时，落入 Tier 3 并接受严格 200 MiB 内存边界检查
    }
  }

  // Tier 3: Blob 内存兜底（严格按声明与实际接收字节校验 < 200 MiB 及页面总内存预算）
  const declaredSize = Math.max(0, Number(fileMeta.size) || 0);
  if (declaredSize >= BLOB_SAFE_LIMIT_BYTES) {
    throw new Error("当前浏览器仅支持内存接收，不能接收 200 MiB 及以上文件，请改用内网 HTTPS 和支持写盘的浏览器");
  }
  if (!memoryBudget.canAllocate(declaredSize)) {
    throw new Error(
      `页面内存预算不足（上限 200 MiB，当前已占用 ${formatBytes(memoryBudget.getUsedBytes())}），请先清理已完成任务`
    );
  }

  const { savedName, renamed } = resolveBatchUniqueName(safeName, batchReserved);
  const ownerId = `blob-writer:${sessionId}:${fileIndex}:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`;
  const chunks = [];
  let receivedBytes = 0;
  let closed = false;
  let usable = true;

  return {
    tier: "blob",
    savedName,
    savedRelativePath: savedName,
    renamed,
    getWrittenBytes() {
      return receivedBytes;
    },
    getFlushedBytes() {
      return receivedBytes;
    },
    isUsable() {
      return usable && !closed;
    },
    async flush() {
      // Blob 模式数据已在 chunks 中，无需额外刷盘
    },
    async write(uint8Array) {
      if (!usable || closed) {
        throw new Error("内存写入器已关闭");
      }
      if (!uint8Array || uint8Array.byteLength === 0) return;
      const len = uint8Array.byteLength;
      if (receivedBytes + len >= BLOB_SAFE_LIMIT_BYTES) {
        usable = false;
        chunks.length = 0;
        memoryBudget.release(ownerId);
        throw new Error("实际接收字节达到或超过 200 MiB 内存上限，已中止接收");
      }
      try {
        memoryBudget.addBytes(ownerId, len);
      } catch (err) {
        usable = false;
        chunks.length = 0;
        memoryBudget.release(ownerId);
        throw err;
      }
      chunks.push(new Uint8Array(uint8Array));
      receivedBytes += len;
    },
    async close() {
      if (closed) return;
      closed = true;
      const blob = new Blob(chunks, { type: mimeType });
      chunks.length = 0;
      triggerBrowserDownload(blob, savedName);
      if (typeof onFileReady === "function") {
        const retainedOwnerId = `blob-retained:${sessionId}:${fileIndex}:${Date.now()}:${Math.random()
          .toString(36)
          .slice(2, 6)}`;
        memoryBudget.transferOwner(ownerId, retainedOwnerId);
        let released = false;
        onFileReady({
          name: savedName,
          savedRelativePath: savedName,
          renamed,
          mime: mimeType,
          size: blob.size,
          blob,
          tier: "blob",
          dispose: () => {
            if (released) return;
            released = true;
            memoryBudget.release(retainedOwnerId);
          },
        });
      } else {
        memoryBudget.release(ownerId);
      }
    },
    async abort() {
      if (closed) return;
      closed = true;
      usable = false;
      chunks.length = 0;
      memoryBudget.release(ownerId);
    },
  };
}
