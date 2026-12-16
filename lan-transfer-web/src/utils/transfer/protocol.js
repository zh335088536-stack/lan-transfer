export const FRAME_HEADER_BYTES = 14;
export const MAX_TRANSFER_FILE_COUNT = 2000;
export const DEFAULT_CHUNK_SIZE = 32 * 1024;
export const MAX_CHUNK_SIZE = 64 * 1024;
export const READ_BLOCK_SIZE = 4 * 1024 * 1024;
export const WRITE_FLUSH_BYTES = 4 * 1024 * 1024;
export const BUFFER_LOW_THRESHOLD = 256 * 1024;
export const BUFFER_HIGH_WATERMARK = 1024 * 1024;

/**
 * 为 14 字节二进制帧头预留空间，计算单帧有效负载上限
 */
export function computePayloadChunkSize(maxMessageSize = 0) {
  const frameBudget =
    maxMessageSize > 0 && maxMessageSize < DEFAULT_CHUNK_SIZE
      ? Math.max(16 * 1024, Math.floor(maxMessageSize / 2))
      : DEFAULT_CHUNK_SIZE;
  return Math.max(1024, frameBudget - FRAME_HEADER_BYTES);
}

export const TRANSFER_TYPE = {
  FILE: 10,
  FOLDER: 20,
  MEDIA: 30,
  TEXT: 40,
};

export const TRANSPORT_MODE = {
  P2P_WEBRTC: 10,
  RELAY_STREAM: 20,
};

export const RECORD_STATUS = {
  TRANSFERRING: 10,
  COMPLETED: 20,
  FAILED: 30,
  CANCELLED: 40,
  REJECTED: 50,
};

// 查表法 CRC32，纯 JS 实现，不依赖 crypto.subtle（HTTP 内网同样可用）
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let k = 0; k < 8; k += 1) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * 封装 14 字节二进制帧头 + 分片负载
 * [fileIndex: uint16][chunkIndex: uint32][payloadLen: uint32][crc32: uint32][payload]
 */
export function encodeChunkFrame(fileIndex, chunkIndex, payloadBytes) {
  const buffer = new ArrayBuffer(FRAME_HEADER_BYTES + payloadBytes.byteLength);
  const view = new DataView(buffer);
  view.setUint16(0, fileIndex, false);
  view.setUint32(2, chunkIndex, false);
  view.setUint32(6, payloadBytes.byteLength, false);
  view.setUint32(10, crc32(payloadBytes), false);
  new Uint8Array(buffer, FRAME_HEADER_BYTES).set(payloadBytes);
  return buffer;
}

export function decodeChunkFrame(arrayBuffer) {
  if (arrayBuffer.byteLength < FRAME_HEADER_BYTES) {
    throw new Error("分片帧头长度异常");
  }
  const view = new DataView(arrayBuffer);
  const fileIndex = view.getUint16(0, false);
  const chunkIndex = view.getUint32(2, false);
  const payloadLen = view.getUint32(6, false);
  const expectedCrc = view.getUint32(10, false);

  if (arrayBuffer.byteLength !== FRAME_HEADER_BYTES + payloadLen) {
    throw new Error("分片负载长度与帧头不匹配");
  }
  const payload = new Uint8Array(arrayBuffer, FRAME_HEADER_BYTES, payloadLen);
  const actualCrc = crc32(payload);
  if (actualCrc !== expectedCrc) {
    throw new Error(`分片校验失败 (file=${fileIndex}, chunk=${chunkIndex})`);
  }
  return { fileIndex, chunkIndex, payload };
}

// eslint-disable-next-line no-control-regex
const ILLEGAL_FILENAME_RE = /[\u0000-\u001f<>:"/\\|?*]/g;

export function sanitizeFileName(rawName) {
  if (typeof rawName !== "string") return "unnamed_file";
  const baseName = rawName.replace(/\\/g, "/").split("/").pop();
  const cleaned = baseName
    .replace(ILLEGAL_FILENAME_RE, "_")
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return "unnamed_file";
  return cleaned.slice(0, 200);
}

export function sanitizeRelativePath(rawPath) {
  if (typeof rawPath !== "string" || rawPath.trim() === "") return null;
  const segments = rawPath
    .replace(/\\/g, "/")
    .replace(/^[A-Za-z]:/, "")
    .split("/")
    .map((seg) => seg.trim())
    .filter((seg) => seg !== "" && seg !== "." && seg !== "..")
    .map((seg) => sanitizeFileName(seg));
  return segments.length > 0 ? segments.join("/").slice(0, 500) : null;
}

export function formatBytes(bytes) {
  const num = Number(bytes) || 0;
  if (num < 1024) return `${num} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = num / 1024;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units[unitIdx]}`;
}

export function formatSpeed(bytesPerSec) {
  return `${formatBytes(bytesPerSec)}/s`;
}

export function formatEta(remainingBytes, bytesPerSec) {
  if (!bytesPerSec || bytesPerSec <= 0 || remainingBytes <= 0) return "--";
  const seconds = Math.ceil(remainingBytes / bytesPerSec);
  if (seconds < 60) return `${seconds}秒`;
  const minutes = Math.floor(seconds / 60);
  const remSec = seconds % 60;
  if (minutes < 60) return `${minutes}分${remSec}秒`;
  const hours = Math.floor(minutes / 60);
  return `${hours}时${minutes % 60}分`;
}

export function detectTransferType(entries) {
  if (entries.some((item) => item.relativePath && item.relativePath.includes("/"))) {
    return TRANSFER_TYPE.FOLDER;
  }
  const allMedia = entries.every((item) => {
    const mime = item.file.type || "";
    return mime.startsWith("image/") || mime.startsWith("video/");
  });
  return allMedia ? TRANSFER_TYPE.MEDIA : TRANSFER_TYPE.FILE;
}

function readAllDirectoryEntries(dirReader) {
  return new Promise((resolve, reject) => {
    const collected = [];
    const readNext = () => {
      dirReader.readEntries((batch) => {
        if (batch.length === 0) {
          resolve(collected);
        } else {
          collected.push(...batch);
          readNext();
        }
      }, reject);
    };
    readNext();
  });
}

async function traverseEntry(entry, prefix = "") {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
    return [{ file, relativePath: sanitizeRelativePath(relativePath) }];
  }
  if (entry.isDirectory) {
    const children = await readAllDirectoryEntries(entry.createReader());
    const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
    const nested = [];
    for (const child of children) {
      const items = await traverseEntry(child, nextPrefix);
      nested.push(...items);
    }
    return nested;
  }
  return [];
}

/**
 * 解析拖拽事件中的文件与嵌套文件夹，保留相对路径
 */
export async function extractDroppedFiles(dataTransfer) {
  const results = [];
  if (dataTransfer.items && dataTransfer.items.length > 0) {
    const entries = [];
    for (const item of Array.from(dataTransfer.items)) {
      if (item.kind !== "file") continue;
      if (typeof item.webkitGetAsEntry === "function") {
        const entry = item.webkitGetAsEntry();
        if (entry) {
          entries.push(entry);
          continue;
        }
      }
      const file = item.getAsFile();
      if (file) {
        results.push({ file, relativePath: sanitizeRelativePath(file.webkitRelativePath || file.name) });
      }
    }
    for (const entry of entries) {
      const walked = await traverseEntry(entry);
      results.push(...walked);
    }
    return results;
  }

  for (const file of Array.from(dataTransfer.files || [])) {
    results.push({ file, relativePath: sanitizeRelativePath(file.webkitRelativePath || file.name) });
  }
  return results;
}

export function generateUuid() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  // 非 HTTPS HTTP 内网兜底生成标准 UUID v4
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}
