import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  BLOB_SAFE_LIMIT_BYTES,
  MemoryBudget,
  createFileWriter,
  pickSaveTarget,
  resolveReceiveStoragePlan,
} from "../src/utils/transfer/file_writer.js";

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

/**
 * 构造共享同一物理 backing Map 的目录句柄，支持创建多个不同 JS 实例但 isSameEntry() 为 true，
 * 并可注入异步延迟放大并发竞态，用于验证互斥分配与关闭失败清理。
 */
function createMemoryDirHandle(name = "root", backing = null, options = {}) {
  const state = backing || { id: Symbol(name), entries: new Map() };
  const delayMs = options.delayMs || 0;
  const failCloseOnceSet = options.failCloseOnceSet || new Set();

  const wait = () => (delayMs > 0 ? new Promise((r) => setTimeout(r, delayMs)) : Promise.resolve());

  const dirHandle = {
    kind: "directory",
    name,
    _state: state,
    _entries: state.entries,
    async isSameEntry(other) {
      return Boolean(other && other._state && other._state.id === state.id);
    },
    async getDirectoryHandle(childName, { create = false } = {}) {
      await wait();
      const existing = state.entries.get(childName);
      if (existing) {
        if (existing.kind !== "directory") {
          const err = new Error("TypeMismatchError");
          err.name = "TypeMismatchError";
          throw err;
        }
        return createMemoryDirHandle(childName, existing.state, options);
      }
      if (!create) {
        const err = new Error("NotFoundError");
        err.name = "NotFoundError";
        throw err;
      }
      const subState = { id: Symbol(childName), entries: new Map() };
      state.entries.set(childName, { kind: "directory", state: subState });
      return createMemoryDirHandle(childName, subState, options);
    },
    async getFileHandle(childName, { create = false } = {}) {
      await wait();
      const existing = state.entries.get(childName);
      if (existing) {
        if (existing.kind !== "file") {
          const err = new Error("TypeMismatchError");
          err.name = "TypeMismatchError";
          throw err;
        }
        return existing.handle;
      }
      if (!create) {
        const err = new Error("NotFoundError");
        err.name = "NotFoundError";
        throw err;
      }
      const fileHandle = createMemoryFileHandle(childName, new Uint8Array(0), failCloseOnceSet);
      state.entries.set(childName, { kind: "file", handle: fileHandle });
      return fileHandle;
    },
    async removeEntry(childName) {
      state.entries.delete(childName);
    },
  };
  return dirHandle;
}

function createMemoryFileHandle(name, initialBytes = new Uint8Array(0), failCloseOnceSet = new Set()) {
  let content = new Uint8Array(initialBytes);
  return {
    kind: "file",
    name,
    getBytes: () => content,
    async getFile() {
      const blob = new Blob([content]);
      blob.arrayBuffer = async () => {
        throw new Error("OPFS 预览/下载路径不应调用 arrayBuffer() 整份读入内存");
      };
      return blob;
    },
    async createWritable() {
      const chunks = [];
      let total = 0;
      return {
        async write(data) {
          const copy = new Uint8Array(data);
          chunks.push(copy);
          total += copy.byteLength;
        },
        async close() {
          if (failCloseOnceSet.has(name)) {
            failCloseOnceSet.delete(name);
            throw new Error("模拟磁盘写满：最终刷盘关闭失败");
          }
          const merged = new Uint8Array(total);
          let offset = 0;
          for (const c of chunks) {
            merged.set(c, offset);
            offset += c.byteLength;
          }
          content = merged;
        },
        async abort() {
          chunks.length = 0;
          total = 0;
        },
      };
    },
  };
}

describe("阶段一 & B：并发同名防覆盖、多句柄同一物理目录、关闭失败释放与 200 MiB 内存边界测试", () => {
  it("并发接收两个不同内容的同名文件（同一目录句柄 & 两个指向同一物理目录的句柄）均应生成两份且哈希正确", async () => {
    const backing = { id: Symbol("phys-dir"), entries: new Map() };
    const handleA = createMemoryDirHandle("downloads", backing, { delayMs: 8 });
    const handleB = createMemoryDirHandle("downloads", backing, { delayMs: 8 });

    const payload1 = crypto.randomBytes(4096);
    const payload2 = crypto.randomBytes(4096);

    // 1. 同一句柄并发分配（keep-both）
    const [w1, w2] = await Promise.all([
      createFileWriter({
        fileMeta: { name: "concurrent.bin", relative_path: "sub/concurrent.bin", size: payload1.byteLength },
        target: { kind: "directory", handle: handleA },
        conflictPolicy: "keep-both",
        sessionId: "s-c1",
        fileIndex: 0,
      }),
      createFileWriter({
        fileMeta: { name: "concurrent.bin", relative_path: "sub/concurrent.bin", size: payload2.byteLength },
        target: { kind: "directory", handle: handleA },
        conflictPolicy: "keep-both",
        sessionId: "s-c2",
        fileIndex: 0,
      }),
    ]);
    await Promise.all([w1.write(payload1).then(() => w1.close()), w2.write(payload2).then(() => w2.close())]);

    assert.notEqual(w1.savedName, w2.savedName);
    const subDir = await handleA.getDirectoryHandle("sub", { create: false });
    const saved1 = await subDir.getFileHandle(w1.savedName, { create: false });
    const saved2 = await subDir.getFileHandle(w2.savedName, { create: false });
    assert.equal(sha256(saved1.getBytes()), sha256(payload1));
    assert.equal(sha256(saved2.getBytes()), sha256(payload2));

    // 2. 两个不同 JS 句柄指向同一物理目录 + 即使勾选 overwrite，并发任务也不能互踩
    const payload3 = crypto.randomBytes(2048);
    const payload4 = crypto.randomBytes(2048);
    const [w3, w4] = await Promise.all([
      createFileWriter({
        fileMeta: { name: "same_phys.bin", relative_path: "same_phys.bin", size: payload3.byteLength },
        target: { kind: "directory", handle: handleA },
        conflictPolicy: "overwrite",
        sessionId: "s-c3",
        fileIndex: 0,
      }),
      createFileWriter({
        fileMeta: { name: "same_phys.bin", relative_path: "same_phys.bin", size: payload4.byteLength },
        target: { kind: "directory", handle: handleB },
        conflictPolicy: "overwrite",
        sessionId: "s-c4",
        fileIndex: 0,
      }),
    ]);
    await Promise.all([w3.write(payload3).then(() => w3.close()), w4.write(payload4).then(() => w4.close())]);

    assert.notEqual(w3.savedName, w4.savedName);
    const f3 = await handleA.getFileHandle(w3.savedName, { create: false });
    const f4 = await handleB.getFileHandle(w4.savedName, { create: false });
    assert.equal(sha256(f3.getBytes()), sha256(payload3));
    assert.equal(sha256(f4.getBytes()), sha256(payload4));
  });

  it("预置旧文件后并发接收两份同名文件（keep-both），旧文件哈希不变；最终写盘失败后预约释放可再次分配", async () => {
    const failCloseOnceSet = new Set(["flaky.bin"]);
    const rootDir = createMemoryDirHandle("downloads", null, { delayMs: 5, failCloseOnceSet });
    const originalData = new Uint8Array(Buffer.from("ORIGINAL_REPORT_CONTENT_V1"));
    const originalHash = sha256(originalData);

    const docsDir = await rootDir.getDirectoryHandle("docs", { create: true });
    const existingHandle = await docsDir.getFileHandle("报告.pdf", { create: true });
    const initWritable = await existingHandle.createWritable();
    await initWritable.write(originalData);
    await initWritable.close();

    const incoming1 = new Uint8Array(Buffer.from("INCOMING_COPY_1"));
    const incoming2 = new Uint8Array(Buffer.from("INCOMING_COPY_2"));

    const [w1, w2] = await Promise.all([
      createFileWriter({
        fileMeta: { name: "报告.pdf", relative_path: "docs/报告.pdf", size: incoming1.byteLength },
        target: { kind: "directory", handle: rootDir },
        conflictPolicy: "keep-both",
        sessionId: "s1",
        fileIndex: 0,
      }),
      createFileWriter({
        fileMeta: { name: "报告.pdf", relative_path: "docs/报告.pdf", size: incoming2.byteLength },
        target: { kind: "directory", handle: rootDir },
        conflictPolicy: "keep-both",
        sessionId: "s2",
        fileIndex: 0,
      }),
    ]);
    await Promise.all([w1.write(incoming1).then(() => w1.close()), w2.write(incoming2).then(() => w2.close())]);

    const origAfter = await docsDir.getFileHandle("报告.pdf", { create: false });
    assert.equal(sha256(origAfter.getBytes()), originalHash);
    assert.equal(sha256((await docsDir.getFileHandle(w1.savedName)).getBytes()), sha256(incoming1));
    assert.equal(sha256((await docsDir.getFileHandle(w2.savedName)).getBytes()), sha256(incoming2));

    // 模拟最终关闭刷盘失败：预约必须自动释放，下一次 overwrite 可重新分配 flaky.bin
    const flakyWriter = await createFileWriter({
      fileMeta: { name: "flaky.bin", relative_path: "flaky.bin", size: 8 },
      target: { kind: "directory", handle: rootDir },
      conflictPolicy: "overwrite",
      sessionId: "s-flaky-1",
      fileIndex: 0,
    });
    await flakyWriter.write(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    await assert.rejects(() => flakyWriter.close(), /最终刷盘关闭失败/);

    const retryWriter = await createFileWriter({
      fileMeta: { name: "flaky.bin", relative_path: "flaky.bin", size: 4 },
      target: { kind: "directory", handle: rootDir },
      conflictPolicy: "overwrite",
      sessionId: "s-flaky-2",
      fileIndex: 0,
    });
    assert.equal(retryWriter.savedName, "flaky.bin");
    await retryWriter.write(new Uint8Array([9, 8, 7, 6]));
    await retryWriter.close();
    assert.deepEqual(Array.from((await rootDir.getFileHandle("flaky.bin")).getBytes()), [9, 8, 7, 6]);
  });

  it("遇到同名目录等无法处理的冲突时应报错并包含具体冲突路径", async () => {
    const rootDir = createMemoryDirHandle("downloads");
    await rootDir.getDirectoryHandle("clash_dir", { create: true });

    await assert.rejects(
      () =>
        resolveReceiveStoragePlan({
          filesMeta: [{ name: "clash_dir", relative_path: "clash_dir", size: 100 }],
          saveTarget: { kind: "directory", handle: rootDir },
        }),
      /clash_dir/
    );
  });

  it("模拟 OPFS 创建失败时，应严格执行 <200 MiB、=200 MiB、>200 MiB 及并发页面总预算", async () => {
    const budget = new MemoryBudget(BLOB_SAFE_LIMIT_BYTES);
    const noDiskCap = { isMobile: false, isWeChat: false, hasFsAccess: false, hasOpfs: true };
    const failingOpfsProbe = async () => false;

    const underPlan = await resolveReceiveStoragePlan({
      filesMeta: [{ name: "ok.bin", size: BLOB_SAFE_LIMIT_BYTES - 1 }],
      saveTarget: null,
      memoryBudget: budget,
      capability: noDiskCap,
      probeOpfs: failingOpfsProbe,
    });
    assert.equal(underPlan.allowed, true);
    assert.equal(underPlan.tier, "blob");

    const equalPlan = await resolveReceiveStoragePlan({
      filesMeta: [{ name: "exact200.bin", size: BLOB_SAFE_LIMIT_BYTES }],
      saveTarget: null,
      memoryBudget: budget,
      capability: noDiskCap,
      probeOpfs: failingOpfsProbe,
    });
    assert.equal(equalPlan.allowed, false);
    assert.match(equalPlan.reason, /200 MiB/);

    const overPlan = await resolveReceiveStoragePlan({
      filesMeta: [{ name: "over200.bin", size: BLOB_SAFE_LIMIT_BYTES + 1024 }],
      saveTarget: null,
      memoryBudget: budget,
      capability: noDiskCap,
      probeOpfs: failingOpfsProbe,
    });
    assert.equal(overPlan.allowed, false);

    const smallBudget = new MemoryBudget(1024);
    let readyInfo = null;
    const wA = await createFileWriter({
      fileMeta: { name: "a.bin", size: 600 },
      preferredTier: "blob",
      memoryBudget: smallBudget,
      sessionId: "s-mem",
      fileIndex: 0,
      onFileReady: (info) => {
        readyInfo = info;
      },
    });
    await wA.write(new Uint8Array(600));
    await wA.close();
    assert.equal(smallBudget.getUsedBytes(), 600);

    const secondPlan = await resolveReceiveStoragePlan({
      filesMeta: [{ name: "b.bin", size: 500 }],
      memoryBudget: smallBudget,
      capability: { hasFsAccess: false, hasOpfs: false },
    });
    assert.equal(secondPlan.allowed, false);

    readyInfo.dispose();
    assert.equal(smallBudget.getUsedBytes(), 0);
  });

  it("OPFS 路径应直接基于磁盘 File 触发下载与预览，不调用 arrayBuffer() 且延迟清理保护下载", async () => {
    const opfsRoot = createMemoryDirHandle("opfs");
    let readyEntry = null;
    const writer = await createFileWriter({
      fileMeta: { name: "photo.jpg", size: 16, mime: "image/jpeg" },
      preferredTier: "opfs",
      opfsRootOverride: opfsRoot,
      sessionId: "s-opfs",
      fileIndex: 0,
      downloadGraceMs: 40,
      onFileReady: (info) => {
        readyEntry = info;
      },
    });

    await writer.write(new Uint8Array(16).fill(7));
    await writer.close();

    assert.ok(readyEntry);
    assert.equal(readyEntry.tier, "opfs");
    assert.equal(opfsRoot._entries.size, 1);

    readyEntry.dispose();
    assert.equal(opfsRoot._entries.size, 1);
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(opfsRoot._entries.size, 0);
  });

  it("D：父目录接收 docs/report.pdf 与子目录并发接收 report.pdf 时（覆盖与保留两份）均不互相覆盖且哈希正确", async () => {
    const rootState = { id: Symbol("downloads"), entries: new Map() };
    const parentHandle = createMemoryDirHandle("Downloads", rootState, { delayMs: 8 });
    const childHandle = await parentHandle.getDirectoryHandle("docs", { create: true });

    // 1. 替换已有文件模式下，父/子目录并发写入同一物理文件也不能互相覆盖
    const contentA = crypto.randomBytes(3072);
    const contentB = crypto.randomBytes(3072);
    const [wA, wB] = await Promise.all([
      createFileWriter({
        fileMeta: { name: "report.pdf", relative_path: "docs/report.pdf", size: contentA.byteLength },
        target: { kind: "directory", handle: parentHandle },
        conflictPolicy: "overwrite",
        sessionId: "s-pc-ov-1",
        fileIndex: 0,
      }),
      createFileWriter({
        fileMeta: { name: "report.pdf", relative_path: "report.pdf", size: contentB.byteLength },
        target: { kind: "directory", handle: childHandle },
        conflictPolicy: "overwrite",
        sessionId: "s-pc-ov-2",
        fileIndex: 0,
      }),
    ]);
    await Promise.all([wA.write(contentA).then(() => wA.close()), wB.write(contentB).then(() => wB.close())]);
    assert.notEqual(wA.savedName, wB.savedName);
    assert.equal(sha256((await childHandle.getFileHandle(wA.savedName)).getBytes()), sha256(contentA));
    assert.equal(sha256((await childHandle.getFileHandle(wB.savedName)).getBytes()), sha256(contentB));

    // 2. 默认保留两份模式下，已有 report.pdf 哈希不变，两个新内容分别保留且哈希正确
    const existingBytes = (await childHandle.getFileHandle("report.pdf")).getBytes();
    const existingHash = sha256(existingBytes);
    const contentC = crypto.randomBytes(2048);
    const contentD = crypto.randomBytes(2048);

    const [wC, wD] = await Promise.all([
      createFileWriter({
        fileMeta: { name: "report.pdf", relative_path: "docs/report.pdf", size: contentC.byteLength },
        target: { kind: "directory", handle: parentHandle },
        conflictPolicy: "keep-both",
        sessionId: "s-pc-kb-1",
        fileIndex: 0,
      }),
      createFileWriter({
        fileMeta: { name: "report.pdf", relative_path: "report.pdf", size: contentD.byteLength },
        target: { kind: "directory", handle: childHandle },
        conflictPolicy: "keep-both",
        sessionId: "s-pc-kb-2",
        fileIndex: 0,
      }),
    ]);
    await Promise.all([wC.write(contentC).then(() => wC.close()), wD.write(contentD).then(() => wD.close())]);
    assert.notEqual(wC.savedName, wD.savedName);
    assert.equal(sha256((await childHandle.getFileHandle("report.pdf")).getBytes()), existingHash);
    assert.equal(sha256((await childHandle.getFileHandle(wC.savedName)).getBytes()), sha256(contentC));
    assert.equal(sha256((await childHandle.getFileHandle(wD.savedName)).getBytes()), sha256(contentD));
  });

  it("第五轮-5：单文件手动选址统一使用目录选择器（不调 showSaveFilePicker），取消前不建文件，零字节文件亦仅在写入器创建后落盘", async () => {
    const dirHandle = createMemoryDirHandle("single-pick-dir");
    const existingBytes = new Uint8Array(Buffer.from("EXISTING_BEFORE_PICK"));
    const existingHash = sha256(existingBytes);
    const existingFile = await dirHandle.getFileHandle("existing.txt", { create: true });
    const initW = await existingFile.createWritable();
    await initW.write(existingBytes);
    await initW.close();

    let dirPickerCalls = 0;
    let savePickerCalls = 0;
    const prevWindow = globalThis.window;
    const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    globalThis.window = {
      isSecureContext: true,
      matchMedia: () => ({ matches: false }),
      showDirectoryPicker: async (opts) => {
        dirPickerCalls += 1;
        assert.equal(opts.mode, "readwrite");
        return dirHandle;
      },
      showSaveFilePicker: async () => {
        savePickerCalls += 1;
        throw new Error("不应调用 showSaveFilePicker");
      },
    };
    Object.defineProperty(globalThis, "navigator", {
      value: { userAgent: "Mozilla/5.0 Chrome/130.0" },
      configurable: true,
    });

    try {
      const target = await pickSaveTarget([{ name: "empty.txt", size: 0 }]);
      assert.equal(dirPickerCalls, 1);
      assert.equal(savePickerCalls, 0);
      assert.equal(target.kind, "directory");
      // 选址确认但尚未收到 file-start（如发送方已取消）时，目录不新增任何文件，原文件哈希不变
      assert.deepEqual(Array.from(dirHandle._entries.keys()), ["existing.txt"]);
      assert.equal(sha256((await dirHandle.getFileHandle("existing.txt")).getBytes()), existingHash);

      // 确认接受并收到 file-start 后，零字节文件走同一目录写入流程落盘
      const zeroWriter = await createFileWriter({
        fileMeta: { name: "empty.txt", relative_path: null, size: 0, mime: "text/plain" },
        target,
        conflictPolicy: "keep-both",
        sessionId: "sess-zero-r5",
        fileIndex: 0,
      });
      await zeroWriter.close();
      assert.equal((await dirHandle.getFileHandle("empty.txt")).getBytes().byteLength, 0);
      assert.equal(sha256((await dirHandle.getFileHandle("existing.txt")).getBytes()), existingHash);
    } finally {
      globalThis.window = prevWindow;
      if (prevNavDesc) {
        Object.defineProperty(globalThis, "navigator", prevNavDesc);
      } else {
        delete globalThis.navigator;
      }
    }
  });
});
