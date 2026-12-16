import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { PeerTransferSession } from "../src/utils/transfer/peer_session.js";
import { BLOB_SAFE_LIMIT_BYTES, MemoryBudget, createFileWriter } from "../src/utils/transfer/file_writer.js";
import { decodeChunkFrame, TRANSPORT_MODE } from "../src/utils/transfer/protocol.js";

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function makeFakeFile(name, bytes, mime = "application/octet-stream") {
  const data = new Uint8Array(bytes);
  return {
    name,
    size: data.byteLength,
    type: mime,
    slice(start = 0, end = data.byteLength) {
      const sub = data.subarray(start, end);
      return makeFakeFile(name, sub, mime);
    },
    async arrayBuffer() {
      return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    },
  };
}

function createMemoryDirHandle() {
  const files = new Map();
  return {
    kind: "directory",
    name: "recv-root",
    files,
    async getDirectoryHandle() {
      const err = new Error("NotFoundError");
      err.name = "NotFoundError";
      throw err;
    },
    async getFileHandle(fileName, { create = false } = {}) {
      if (files.has(fileName)) return files.get(fileName);
      if (!create) {
        const err = new Error("NotFoundError");
        err.name = "NotFoundError";
        throw err;
      }
      let committed = new Uint8Array(0);
      const handle = {
        kind: "file",
        name: fileName,
        writeCalls: 0,
        closeCalls: 0,
        getBytes: () => committed,
        async createWritable() {
          const parts = [];
          let len = 0;
          return {
            async write(chunk) {
              handle.writeCalls += 1;
              const copy = new Uint8Array(chunk);
              parts.push(copy);
              len += copy.byteLength;
            },
            async close() {
              handle.closeCalls += 1;
              const out = new Uint8Array(len);
              let off = 0;
              for (const p of parts) {
                out.set(p, off);
                off += p.byteLength;
              }
              committed = out;
            },
            async abort() {
              parts.length = 0;
              len = 0;
            },
          };
        },
      };
      files.set(fileName, handle);
      return handle;
    },
  };
}

function createFakeChannelPair({ onMessageSend } = {}) {
  function makeSide() {
    const listeners = new Map();
    return {
      readyState: "open",
      binaryType: "arraybuffer",
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      onopen: null,
      onmessage: null,
      onclose: null,
      peer: null,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        if (listeners.has(type)) listeners.get(type).delete(fn);
      },
      send(data) {
        if (this.readyState !== "open") {
          throw new Error("Channel closed");
        }
        if (typeof onMessageSend === "function") {
          const action = onMessageSend(data, this, this.peer);
          if (action === "drop") return;
        }
        const target = this.peer;
        queueMicrotask(() => {
          if (target && target.readyState === "open" && typeof target.onmessage === "function") {
            target.onmessage({ data });
          }
        });
      },
      close() {
        if (this.readyState === "closed") return;
        this.readyState = "closed";
        if (typeof this.onclose === "function") this.onclose();
        if (listeners.has("close")) {
          for (const fn of listeners.get("close")) fn();
        }
      },
    };
  }
  const a = makeSide();
  const b = makeSide();
  a.peer = b;
  b.peer = a;
  return [a, b];
}

function createRelayPair() {
  const relayStore = new Map();
  const uploadCalls = [];

  const uploadRelayFileFn = async ({ sessionId, fileIndex, attempt, offset, file }) => {
    const slice = file.slice(offset);
    const buf = new Uint8Array(await slice.arrayBuffer());
    uploadCalls.push({ fileIndex, attempt, offset, bytes: buf.byteLength });
    const key = `${sessionId}:${fileIndex}:${attempt}:${offset}`;
    const waiter = relayStore.get(key);
    if (waiter && waiter.resolve) {
      waiter.resolve(buf);
    } else {
      relayStore.set(key, { buf });
    }
  };

  const fetchFn = async (url) => {
    const parsed = new URL(url, "http://localhost");
    const parts = parsed.pathname.split("/");
    const sessionId = decodeURIComponent(parts[3]);
    const fileIndex = Number(parts[4]);
    const attempt = Number(parsed.searchParams.get("attempt") || "0");
    const offset = Number(parsed.searchParams.get("offset") || "0");
    const key = `${sessionId}:${fileIndex}:${attempt}:${offset}`;

    let buf;
    const existing = relayStore.get(key);
    if (existing && existing.buf) {
      buf = existing.buf;
    } else {
      buf = await new Promise((resolve) => relayStore.set(key, { resolve }));
    }

    let cursor = 0;
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-length": String(buf.byteLength) }),
      body: {
        getReader() {
          return {
            async read() {
              if (cursor >= buf.byteLength) return { done: true, value: undefined };
              const next = Math.min(cursor + 16384, buf.byteLength);
              const chunk = buf.subarray(cursor, next);
              cursor = next;
              return { done: false, value: chunk };
            },
            async cancel() {},
          };
        },
      },
    };
  };

  return { uploadRelayFileFn, fetchFn, uploadCalls };
}

function attachP2PPair(sender, receiver, onMessageSend) {
  const [ctrlTx, ctrlRx] = createFakeChannelPair();
  const [dataTx, dataRx] = createFakeChannelPair({ onMessageSend });
  sender.channelGeneration = 1;
  receiver.channelGeneration = 1;
  sender.ctrlChannel = ctrlTx;
  sender.dataChannel = dataTx;
  receiver.ctrlChannel = ctrlRx;
  receiver.dataChannel = dataRx;
  sender.setupCtrlChannel(ctrlTx, 1);
  sender.setupDataChannel(dataTx, 1);
  receiver.setupCtrlChannel(ctrlRx, 1);
  receiver.setupDataChannel(dataRx, 1);
  return { ctrlTx, ctrlRx, dataTx, dataRx };
}

describe("阶段三、四 & D：生产 14 字节帧、待确认回执补发、尾段断线 4 种必测时序测试", () => {
  it("生产 P2P 收发循环应接入 14 字节 CRC32 帧，支持 0 字节与末片不足一整片，并由接收端确认完成", async () => {
    const data0 = new Uint8Array(0);
    const data1 = crypto.randomBytes(32754 * 2 + 123);
    const files = [
      { file: makeFakeFile("empty.txt", data0, "text/plain"), relativePath: null },
      { file: makeFakeFile("payload.bin", data1), relativePath: null },
    ];
    const filesMeta = files.map((f) => ({
      name: f.file.name,
      relative_path: null,
      size: f.file.size,
      mime: f.file.type,
    }));
    const saveDir = createMemoryDirHandle();

    const receiverSignals = [];
    const senderStatuses = [];
    const wireFrames = [];
    let senderCompleted = false;
    let receiverCompleted = false;

    const sender = new PeerTransferSession({
      sessionId: "sess-p2p-1",
      role: "sender",
      peerId: "peer-rx",
      files,
      filesMeta,
      sendSignal: () => {},
      onUpdate: (info) => senderStatuses.push(info.status),
      onComplete: () => {
        senderCompleted = true;
      },
      onError: (e) => assert.fail(`sender unexpected error: ${e}`),
    });

    const receiver = new PeerTransferSession({
      sessionId: "sess-p2p-1",
      role: "receiver",
      peerId: "peer-tx",
      filesMeta,
      saveTarget: { kind: "directory", handle: saveDir },
      sendSignal: (msg) => receiverSignals.push(msg),
      onComplete: () => {
        receiverCompleted = true;
      },
      onError: (e) => assert.fail(`receiver unexpected error: ${e}`),
    });

    attachP2PPair(sender, receiver, (data) => {
      if (typeof data !== "string") {
        wireFrames.push(decodeChunkFrame(data));
      }
    });
    sender.tryBeginP2PSending(1);

    for (let i = 0; i < 100 && !receiverCompleted; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }

    assert.equal(receiverCompleted, true);
    assert.equal(wireFrames.length, 3);
    assert.equal(wireFrames[2].payload.byteLength, 123);
    assert.equal(senderCompleted, false);
    assert.ok(senderStatuses.includes("awaiting_ack"));

    const rxCompleteMsg = receiverSignals.find((m) => m.type === "transfer:complete");
    assert.equal(rxCompleteMsg.deliveryMode, "saved");

    sender.handleAuthoritativeResult({
      sessionId: "sess-p2p-1",
      status: "completed",
      deliveryMode: rxCompleteMsg.deliveryMode,
      transportMode: TRANSPORT_MODE.P2P_WEBRTC,
      avgSpeedBps: rxCompleteMsg.avgSpeedBps,
    });
    assert.equal(senderCompleted, true);
    assert.equal(sha256(saveDir.files.get("empty.txt").getBytes()), sha256(data0));
    assert.equal(sha256(saveDir.files.get("payload.bin").getBytes()), sha256(data1));
  });

  it("D-时序1：文件关闭后发送回执时 WS 断开，重连后补发回执，两端收敛且文件仅保存一次", async () => {
    const data = crypto.randomBytes(20000);
    const files = [{ file: makeFakeFile("receipt.bin", data), relativePath: null }];
    const filesMeta = [
      { name: "receipt.bin", relative_path: null, size: data.byteLength, mime: "application/octet-stream" },
    ];
    const saveDir = createMemoryDirHandle();

    let wsConnected = false; // 模拟文件关闭瞬间 WS 已断
    let savedPendingReceipt = null;
    let senderDone = false;
    const serverReceiptsReceived = [];

    const sender = new PeerTransferSession({
      sessionId: "sess-d1",
      role: "sender",
      peerId: "peer-rx",
      files,
      filesMeta,
      sendSignal: () => {},
      onComplete: () => {
        senderDone = true;
      },
    });

    const receiver = new PeerTransferSession({
      sessionId: "sess-d1",
      role: "receiver",
      peerId: "peer-tx",
      filesMeta,
      saveTarget: { kind: "directory", handle: saveDir },
      sendSignal: (msg) => {
        if (!wsConnected) return false;
        if (msg.type === "transfer:complete") {
          serverReceiptsReceived.push(msg);
          sender.handleAuthoritativeResult({
            sessionId: msg.sessionId,
            status: "completed",
            deliveryMode: msg.deliveryMode,
            transportMode: msg.transportMode,
            avgSpeedBps: msg.avgSpeedBps,
          });
        }
        return true;
      },
      onPendingReceipt: (receipt) => {
        savedPendingReceipt = receipt;
      },
    });

    attachP2PPair(sender, receiver);
    sender.tryBeginP2PSending(1);

    for (let i = 0; i < 80 && !savedPendingReceipt; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }

    // WS 断开期间服务端未收到回执，发送端尚未完成，但接收方保留了待确认回执
    assert.ok(savedPendingReceipt);
    assert.equal(serverReceiptsReceived.length, 0);
    assert.equal(senderDone, false);
    assert.equal(saveDir.files.get("receipt.bin").closeCalls, 1);

    // 模拟 WS 重连收到 welcome 后补发待确认回执
    wsConnected = true;
    receiver.sendSignal(savedPendingReceipt);

    assert.equal(serverReceiptsReceived.length, 1);
    assert.equal(senderDone, true);
    assert.equal(saveDir.files.get("receipt.bin").closeCalls, 1);
    assert.equal(sha256(saveDir.files.get("receipt.bin").getBytes()), sha256(data));
  });

  it("D-时序2：文件完整落盘且 P2P 正常关闭、服务端回执故意延迟时，中继上传应为零且最终成功", async () => {
    const data = crypto.randomBytes(50000);
    const files = [{ file: makeFakeFile("delayed.bin", data), relativePath: null }];
    const filesMeta = [
      { name: "delayed.bin", relative_path: null, size: data.byteLength, mime: "application/octet-stream" },
    ];
    const saveDir = createMemoryDirHandle();
    const { uploadRelayFileFn, fetchFn, uploadCalls } = createRelayPair();

    let sender;
    let receiver;
    let senderDone = false;
    let delayedCompleteReceipt = null;
    const senderStatuses = [];

    const routeSignal = (msg) => {
      queueMicrotask(() => {
        if (msg.type === "transfer:resume_request") {
          receiver.handleResumeRequest(msg);
        } else if (msg.type === "transfer:resume_ack") {
          sender.handleResumeAck(msg);
        } else if (msg.type === "relay:ready") {
          receiver.receiveFromRelay(msg);
        } else if (msg.type === "transfer:complete") {
          // 故意延迟服务端回执转发
          delayedCompleteReceipt = msg;
        }
      });
    };

    sender = new PeerTransferSession({
      sessionId: "sess-d2",
      role: "sender",
      peerId: "peer-rx",
      files,
      filesMeta,
      relayEnabled: true,
      uploadRelayFileFn,
      checkServerResultFn: async () => ({ status: "accepted" }),
      sendSignal: routeSignal,
      onUpdate: (info) => senderStatuses.push(info.status),
      onComplete: () => {
        senderDone = true;
      },
      onError: (e) => assert.fail(`unexpected sender error: ${e}`),
    });

    receiver = new PeerTransferSession({
      sessionId: "sess-d2",
      role: "receiver",
      peerId: "peer-tx",
      filesMeta,
      saveTarget: { kind: "directory", handle: saveDir },
      relayEnabled: true,
      fetchFn,
      sendSignal: routeSignal,
      onError: (e) => assert.fail(`unexpected receiver error: ${e}`),
    });

    const { dataTx, dataRx } = attachP2PPair(sender, receiver);
    sender.tryBeginP2PSending(1);

    for (let i = 0; i < 80 && !delayedCompleteReceipt; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(delayedCompleteReceipt);

    // 此时 P2P 通道正常关闭，服务端回执尚未送达发送端
    dataTx.close();
    dataRx.close();
    await new Promise((r) => setTimeout(r, 60));

    // 中继上传必须为零，发送端保持 awaiting_ack
    assert.equal(uploadCalls.length, 0);
    assert.equal(senderDone, false);
    assert.ok(senderStatuses.includes("awaiting_ack"));

    // 延迟的服务端回执最终到达
    sender.handleAuthoritativeResult({
      sessionId: "sess-d2",
      status: "completed",
      deliveryMode: delayedCompleteReceipt.deliveryMode,
      transportMode: TRANSPORT_MODE.P2P_WEBRTC,
      avgSpeedBps: delayedCompleteReceipt.avgSpeedBps,
    });
    assert.equal(senderDone, true);
    assert.equal(uploadCalls.length, 0);
    assert.equal(sha256(saveDir.files.get("delayed.bin").getBytes()), sha256(data));
  });

  it("D-时序3：末个文件最后一帧发出后在途丢失导致尾部缺字节时，只补缺失尾部字节且逐文件 SHA-256 一致", async () => {
    const f0 = crypto.randomBytes(40000);
    const f1 = crypto.randomBytes(32754 * 2 + 5000); // 共 3 片，丢掉最后第 3 片（5000B）+ file-end + session-end
    const files = [
      { file: makeFakeFile("f0.bin", f0), relativePath: null },
      { file: makeFakeFile("f1.bin", f1), relativePath: null },
    ];
    const filesMeta = files.map((f) => ({
      name: f.file.name,
      relative_path: null,
      size: f.file.size,
      mime: f.file.type,
    }));
    const saveDir = createMemoryDirHandle();
    const { uploadRelayFileFn, fetchFn, uploadCalls } = createRelayPair();

    let sender;
    let receiver;
    let senderDone = false;
    let receiverDone = false;

    const routeSignal = (msg) => {
      queueMicrotask(() => {
        if (msg.type === "transfer:resume_request") {
          receiver.handleResumeRequest(msg);
        } else if (msg.type === "transfer:resume_ack") {
          sender.handleResumeAck(msg);
        } else if (msg.type === "relay:ready") {
          receiver.receiveFromRelay(msg);
        } else if (msg.type === "transfer:complete") {
          sender.handleAuthoritativeResult({
            sessionId: msg.sessionId,
            status: "completed",
            deliveryMode: msg.deliveryMode,
            transportMode: msg.transportMode,
            avgSpeedBps: msg.avgSpeedBps,
          });
        }
      });
    };

    sender = new PeerTransferSession({
      sessionId: "sess-d3-tail",
      role: "sender",
      peerId: "peer-rx",
      files,
      filesMeta,
      relayEnabled: true,
      uploadRelayFileFn,
      checkServerResultFn: async () => ({ status: "accepted" }),
      sendSignal: routeSignal,
      onComplete: () => {
        senderDone = true;
      },
      onError: (e) => assert.fail(`sender error: ${e}`),
    });

    receiver = new PeerTransferSession({
      sessionId: "sess-d3-tail",
      role: "receiver",
      peerId: "peer-tx",
      filesMeta,
      saveTarget: { kind: "directory", handle: saveDir },
      relayEnabled: true,
      fetchFn,
      sendSignal: routeSignal,
      onComplete: () => {
        receiverDone = true;
      },
      onError: (e) => assert.fail(`receiver error: ${e}`),
    });

    // 模拟发送端把最后一片 + file-end + session-end 都已入队（allDataSent=true），但第 3 片在途丢失且通道断开
    let tailDropped = false;
    attachP2PPair(sender, receiver, (data, txSide, rxSide) => {
      if (typeof data !== "string") {
        const decoded = decodeChunkFrame(data);
        if (decoded.fileIndex === 1 && decoded.chunkIndex === 2) {
          tailDropped = true;
          return "drop";
        }
      } else if (tailDropped) {
        const parsed = JSON.parse(data);
        if (parsed.type === "session-end") {
          queueMicrotask(() => {
            txSide.close();
            rxSide.close();
          });
        }
        return "drop";
      }
      return "pass";
    });

    sender.tryBeginP2PSending(1);

    for (let i = 0; i < 200 && (!senderDone || !receiverDone); i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.equal(tailDropped, true);
    assert.equal(senderDone, true);
    assert.equal(receiverDone, true);

    // f0 只关闭一次且未重传；f1 只经中继补传缺失的最后 5000 字节！
    assert.equal(saveDir.files.get("f0.bin").closeCalls, 1);
    assert.equal(uploadCalls.length, 1);
    assert.equal(uploadCalls[0].fileIndex, 1);
    assert.equal(uploadCalls[0].offset, 32754 * 2);
    assert.equal(uploadCalls[0].bytes, 5000);

    assert.equal(sha256(saveDir.files.get("f0.bin").getBytes()), sha256(f0));
    assert.equal(sha256(saveDir.files.get("f1.bin").getBytes()), sha256(f1));
  });

  it("D-时序4：所有文件已提交，唯独 session-end 未到达时，接收方补发完成回执、零中继上传且双方结束等待", async () => {
    const f0 = crypto.randomBytes(15000);
    const files = [{ file: makeFakeFile("only_session_end_lost.bin", f0), relativePath: null }];
    const filesMeta = [
      { name: "only_session_end_lost.bin", relative_path: null, size: f0.byteLength, mime: "application/octet-stream" },
    ];
    const saveDir = createMemoryDirHandle();
    const { uploadRelayFileFn, fetchFn, uploadCalls } = createRelayPair();

    let sender;
    let receiver;
    let senderDone = false;
    let receiverDone = false;

    const routeSignal = (msg) => {
      queueMicrotask(() => {
        if (msg.type === "transfer:resume_request") {
          receiver.handleResumeRequest(msg);
        } else if (msg.type === "transfer:resume_ack") {
          sender.handleResumeAck(msg);
        } else if (msg.type === "relay:ready") {
          receiver.receiveFromRelay(msg);
        } else if (msg.type === "transfer:complete") {
          sender.handleAuthoritativeResult({
            sessionId: msg.sessionId,
            status: "completed",
            deliveryMode: msg.deliveryMode,
            transportMode: msg.transportMode,
            avgSpeedBps: msg.avgSpeedBps,
          });
        }
      });
    };

    sender = new PeerTransferSession({
      sessionId: "sess-d4-no-end",
      role: "sender",
      peerId: "peer-rx",
      files,
      filesMeta,
      relayEnabled: true,
      ackTimeoutMs: 60, // 短超时触发自动断点核对
      uploadRelayFileFn,
      checkServerResultFn: async () => ({ status: "accepted" }),
      sendSignal: routeSignal,
      onComplete: () => {
        senderDone = true;
      },
      onError: (e) => assert.fail(`sender error: ${e}`),
    });

    receiver = new PeerTransferSession({
      sessionId: "sess-d4-no-end",
      role: "receiver",
      peerId: "peer-tx",
      filesMeta,
      saveTarget: { kind: "directory", handle: saveDir },
      relayEnabled: true,
      fetchFn,
      sendSignal: routeSignal,
      onComplete: () => {
        receiverDone = true;
      },
      onError: (e) => assert.fail(`receiver error: ${e}`),
    });

    // 唯独丢弃 session-end 标记
    attachP2PPair(sender, receiver, (data) => {
      if (typeof data === "string" && JSON.parse(data).type === "session-end") {
        return "drop";
      }
      return "pass";
    });

    sender.tryBeginP2PSending(1);

    for (let i = 0; i < 150 && (!senderDone || !receiverDone); i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.equal(receiverDone, true);
    assert.equal(senderDone, true);
    assert.equal(uploadCalls.length, 0);
    assert.equal(saveDir.files.get("only_session_end_lost.bin").closeCalls, 1);
    assert.equal(sha256(saveDir.files.get("only_session_end_lost.bin").getBytes()), sha256(f0));
  });

  it("缺少流式 response.body 时，大文件中继接收绝不得调用整包 arrayBuffer()", async () => {
    let arrayBufferCalled = false;
    let errorMsg = "";

    const receiver = new PeerTransferSession({
      sessionId: "sess-no-stream-big",
      role: "receiver",
      peerId: "peer-tx",
      filesMeta: [{ name: "huge.mp4", relative_path: null, size: BLOB_SAFE_LIMIT_BYTES, mime: "video/mp4" }],
      saveTarget: { kind: "directory", handle: createMemoryDirHandle() },
      memoryBudget: new MemoryBudget(BLOB_SAFE_LIMIT_BYTES),
      sendSignal: () => {},
      fetchFn: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ "content-length": String(BLOB_SAFE_LIMIT_BYTES) }),
        body: null,
        async arrayBuffer() {
          arrayBufferCalled = true;
          return new ArrayBuffer(0);
        },
      }),
      onError: (msg) => {
        errorMsg = msg;
      },
    });

    await receiver.receiveFromRelay({ generation: 2, startFileIndex: 0, startOffset: 0, committedFiles: [] });

    assert.equal(arrayBufferCalled, false);
    assert.match(errorMsg, /不支持流式下载/);
  });

  it("用户取消与断点切换同时发生时应安全中止，不触发中继上传", async () => {
    const uploadCalls = [];
    const sender = new PeerTransferSession({
      sessionId: "sess-cancel-race",
      role: "sender",
      peerId: "peer-rx",
      files: [{ file: makeFakeFile("a.bin", new Uint8Array(1000)), relativePath: null }],
      filesMeta: [{ name: "a.bin", relative_path: null, size: 1000, mime: "application/octet-stream" }],
      relayEnabled: true,
      uploadRelayFileFn: async (args) => uploadCalls.push(args),
      sendSignal: () => {},
    });

    sender.channelGeneration = 1;
    sender.initiateResumeToRelay();
    const pendingGen = sender.channelGeneration;
    sender.cancel(true);
    await sender.handleResumeAck({ generation: pendingGen, fileIndex: 0, offset: 500, committedFiles: [] });

    assert.equal(sender.cancelled, true);
    assert.equal(uploadCalls.length, 0);
  });

  it("A：取消与落盘竞争时（完成先到 & 取消先到）均以服务端首次终态收敛，本地文件事实准确且断网失败/取消入队不回声", async () => {
    // 1. 接收端本地已完成保存，服务端先裁定取消 -> 接收端收敛为 cancelled 但保留 localFileState="saved"，且不回发新取消
    const rxReports = [];
    const rxStatuses = [];
    const receiver = new PeerTransferSession({
      sessionId: "sess-race-cancel-wins",
      role: "receiver",
      peerId: "peer-tx",
      filesMeta: [{ name: "a.bin", relative_path: null, size: 10, mime: "application/octet-stream" }],
      saveTarget: { kind: "directory", handle: createMemoryDirHandle() },
      sendSignal: () => true,
      onPendingReport: (r) => rxReports.push(r),
      onUpdate: (info) => rxStatuses.push({ status: info.status, localFileState: info.localFileState }),
    });
    receiver.completeAsReceiver();
    assert.equal(rxReports.length, 1);
    assert.equal(rxReports[0].type, "transfer:complete");

    receiver.handleAuthoritativeResult({ sessionId: "sess-race-cancel-wins", status: "cancelled" });
    const lastRx = rxStatuses[rxStatuses.length - 1];
    assert.equal(lastRx.status, "cancelled");
    assert.equal(lastRx.localFileState, "saved");
    // 服务端触发的清理绝不回发新的 cancel 或 fail
    assert.equal(rxReports.length, 1);

    // 2. 发送端本地先点取消（断网先入待报队列），但服务端先裁定完成 -> 发送端收敛为 completed，后续迟到 failed 不改写
    const txReports = [];
    const txStatuses = [];
    const sender = new PeerTransferSession({
      sessionId: "sess-race-complete-wins",
      role: "sender",
      peerId: "peer-rx",
      files: [{ file: makeFakeFile("a.bin", new Uint8Array(10)), relativePath: null }],
      filesMeta: [{ name: "a.bin", relative_path: null, size: 10, mime: "application/octet-stream" }],
      sendSignal: () => false, // 断网
      onPendingReport: (r) => txReports.push(r),
      onUpdate: (info) => txStatuses.push(info.status),
    });
    sender.cancel(true, "用户取消");
    assert.equal(txReports.length, 1);
    assert.equal(txReports[0].type, "transfer:cancel");

    sender.handleAuthoritativeResult({
      sessionId: "sess-race-complete-wins",
      status: "completed",
      deliveryMode: "saved",
    });
    assert.equal(txStatuses[txStatuses.length - 1], "completed");

    // 重复/迟到结果不能再改写已确认终态
    sender.handleAuthoritativeResult({ sessionId: "sess-race-complete-wins", status: "failed", errorMessage: "late" });
    assert.equal(txStatuses[txStatuses.length - 1], "completed");

    // 3. 接收端断网时写盘失败 -> 先记录 transfer:fail 待报
    const failReports = [];
    const rxFail = new PeerTransferSession({
      sessionId: "sess-offline-fail",
      role: "receiver",
      peerId: "peer-tx",
      filesMeta: [{ name: "disk.bin", relative_path: null, size: 10, mime: "application/octet-stream" }],
      sendSignal: () => false,
      onPendingReport: (r) => failReports.push(r),
      onError: () => {},
    });
    rxFail.fail("磁盘空间不足");
    assert.equal(failReports.length, 1);
    assert.equal(failReports[0].type, "transfer:fail");
    assert.match(failReports[0].message, /磁盘空间不足/);
  });

  it("B：末个文件缺尾片且 P2P 与 WS 同时断开，分别测发送方先上线与接收方先上线，均仅补剩余字节且 SHA-256 一致", async () => {
    async function runSimultaneousDisconnect(reconnectOrder) {
      const f0 = crypto.randomBytes(36000);
      const f1 = crypto.randomBytes(32754 * 2 + 5000);
      const files = [
        { file: makeFakeFile("f0.bin", f0), relativePath: null },
        { file: makeFakeFile("f1.bin", f1), relativePath: null },
      ];
      const filesMeta = files.map((f) => ({
        name: f.file.name,
        relative_path: null,
        size: f.file.size,
        mime: f.file.type,
      }));
      const saveDir = createMemoryDirHandle();
      const { uploadRelayFileFn, fetchFn, uploadCalls } = createRelayPair();

      let senderOnline = true;
      let receiverOnline = true;
      let sender;
      let receiver;
      let senderDone = false;
      let receiverDone = false;

      const sendFromSender = (msg) => {
        if (!senderOnline) return false;
        if (!receiverOnline) return true; // 发送方已在线但接收方仍离线，消息无法投递
        queueMicrotask(() => {
          if (msg.type === "transfer:resume_request") receiver.handleResumeRequest(msg);
          else if (msg.type === "relay:ready") receiver.receiveFromRelay(msg);
        });
        return true;
      };

      const sendFromReceiver = (msg) => {
        if (!receiverOnline) return false;
        if (!senderOnline) return true;
        queueMicrotask(() => {
          if (msg.type === "relay:request") sender.probeAfterReconnect();
          else if (msg.type === "transfer:resume_ack") sender.handleResumeAck(msg);
          else if (msg.type === "transfer:complete") {
            sender.handleAuthoritativeResult({
              sessionId: msg.sessionId,
              status: "completed",
              deliveryMode: msg.deliveryMode,
              transportMode: msg.transportMode,
              avgSpeedBps: msg.avgSpeedBps,
            });
          }
        });
        return true;
      };

      sender = new PeerTransferSession({
        sessionId: `sess-both-drop-${reconnectOrder}`,
        role: "sender",
        peerId: "peer-rx",
        files,
        filesMeta,
        relayEnabled: true,
        resumeAckTimeoutMs: 50,
        uploadRelayFileFn,
        checkServerResultFn: async () => ({ status: "accepted" }),
        sendSignal: sendFromSender,
        onComplete: () => {
          senderDone = true;
        },
        onError: (e) => assert.fail(`sender error (${reconnectOrder}): ${e}`),
      });

      receiver = new PeerTransferSession({
        sessionId: `sess-both-drop-${reconnectOrder}`,
        role: "receiver",
        peerId: "peer-tx",
        filesMeta,
        saveTarget: { kind: "directory", handle: saveDir },
        relayEnabled: true,
        fetchFn,
        sendSignal: sendFromReceiver,
        onComplete: () => {
          receiverDone = true;
        },
        onError: (e) => assert.fail(`receiver error (${reconnectOrder}): ${e}`),
      });

      // 模拟末个文件最后 5000B 在途丢失，同时 P2P 与双端 WS 断开
      let tailDropped = false;
      attachP2PPair(sender, receiver, (data, txSide, rxSide) => {
        if (typeof data !== "string") {
          const decoded = decodeChunkFrame(data);
          if (decoded.fileIndex === 1 && decoded.chunkIndex === 2) {
            tailDropped = true;
            return "drop";
          }
        } else if (tailDropped) {
          const parsed = JSON.parse(data);
          if (parsed.type === "session-end") {
            queueMicrotask(() => {
              senderOnline = false;
              receiverOnline = false;
              txSide.close();
              rxSide.close();
            });
          }
          return "drop";
        }
        return "pass";
      });

      sender.tryBeginP2PSending(1);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(tailDropped, true);
      assert.equal(senderDone, false);
      assert.equal(receiverDone, false);

      if (reconnectOrder === "sender-first") {
        // 发送方先恢复上线 -> 首次探询因接收方离线超时进入 unconfirmed
        senderOnline = true;
        sender.probeAfterReconnect();
        await new Promise((r) => setTimeout(r, 90));
        assert.equal(senderDone, false);
        assert.equal(uploadCalls.length, 0);

        // 接收方稍后恢复上线 -> 收到 welcome 后唤醒发送方再次核对并仅补 5000B
        receiverOnline = true;
        assert.equal(receiver.isAwaitingResumeWakeup(), true);
        sendFromReceiver({ type: "relay:request", to: sender.peerId, sessionId: receiver.sessionId });
      } else {
        // 接收方先恢复上线 -> 发送唤醒信号（此时发送方还离线）
        receiverOnline = true;
        assert.equal(receiver.isAwaitingResumeWakeup(), true);
        sendFromReceiver({ type: "relay:request", to: sender.peerId, sessionId: receiver.sessionId });
        await new Promise((r) => setTimeout(r, 40));

        // 发送方稍后恢复上线 -> welcome 触发 probeAfterReconnect 并仅补 5000B
        senderOnline = true;
        sender.probeAfterReconnect();
      }

      for (let i = 0; i < 150 && (!senderDone || !receiverDone); i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }

      assert.equal(senderDone, true);
      assert.equal(receiverDone, true);
      assert.equal(saveDir.files.get("f0.bin").closeCalls, 1);
      assert.equal(uploadCalls.length, 1);
      assert.equal(uploadCalls[0].fileIndex, 1);
      assert.equal(uploadCalls[0].offset, 32754 * 2);
      assert.equal(uploadCalls[0].bytes, 5000);
      assert.equal(sha256(saveDir.files.get("f0.bin").getBytes()), sha256(f0));
      assert.equal(sha256(saveDir.files.get("f1.bin").getBytes()), sha256(f1));
    }

    await runSimultaneousDisconnect("sender-first");
    await runSimultaneousDisconnect("receiver-first");
  });

  it("第四轮-2.2 & 2.4：首次探询超时前收到三次连续唤醒应合并为一次补问，且中断立即停旧进度定时器", async () => {
    const f0 = crypto.randomBytes(32754 + 4000);
    const files = [{ file: makeFakeFile("coalesce.bin", f0), relativePath: null }];
    const filesMeta = [
      { name: "coalesce.bin", relative_path: null, size: f0.byteLength, mime: "application/octet-stream" },
    ];
    const saveDir = createMemoryDirHandle();
    const { uploadRelayFileFn, fetchFn, uploadCalls } = createRelayPair();

    let receiverOnline = false;
    let resumeRequestCount = 0;
    let senderDone = false;
    let receiverDone = false;
    let sender;
    let receiver;

    sender = new PeerTransferSession({
      sessionId: "sess-r4-wakeup",
      role: "sender",
      peerId: "peer-rx",
      files,
      filesMeta,
      relayEnabled: true,
      resumeAckTimeoutMs: 50,
      uploadRelayFileFn,
      checkServerResultFn: async () => ({ status: "accepted" }),
      sendSignal: (msg) => {
        if (msg.type === "transfer:resume_request") {
          resumeRequestCount += 1;
          if (receiverOnline) {
            queueMicrotask(() => receiver.handleResumeRequest(msg));
          }
        } else if (msg.type === "relay:ready") {
          queueMicrotask(() => receiver.receiveFromRelay(msg));
        }
        return true;
      },
      onComplete: () => {
        senderDone = true;
      },
      onError: (e) => assert.fail(`sender error: ${e}`),
    });

    receiver = new PeerTransferSession({
      sessionId: "sess-r4-wakeup",
      role: "receiver",
      peerId: "peer-tx",
      filesMeta,
      saveTarget: { kind: "directory", handle: saveDir },
      relayEnabled: true,
      fetchFn,
      sendSignal: (msg) => {
        if (msg.type === "transfer:resume_ack") {
          queueMicrotask(() => sender.handleResumeAck(msg));
        } else if (msg.type === "transfer:complete") {
          queueMicrotask(() =>
            sender.handleAuthoritativeResult({
              sessionId: msg.sessionId,
              status: "completed",
              deliveryMode: msg.deliveryMode,
              transportMode: msg.transportMode,
              avgSpeedBps: msg.avgSpeedBps,
            })
          );
        }
        return true;
      },
      onComplete: () => {
        receiverDone = true;
      },
      onError: (e) => assert.fail(`receiver error: ${e}`),
    });

    // 传输第 1 片后中断 P2P（模拟文件未发完即中断，且此时接收方暂时离线）
    let dropped = false;
    attachP2PPair(sender, receiver, (data, txSide, rxSide) => {
      if (typeof data !== "string") {
        const decoded = decodeChunkFrame(data);
        if (decoded.chunkIndex === 1 && !dropped) {
          dropped = true;
          queueMicrotask(() => {
            txSide.close();
            rxSide.close();
          });
          return "drop";
        }
      } else if (dropped) {
        return "drop";
      }
      return "pass";
    });

    sender.tryBeginP2PSending(1);
    await new Promise((r) => setTimeout(r, 20));

    // 中断后旧进度定时器必须已停止，且处于 isInterruptedNeedingReconnect 状态，第 1 次探询已在途
    assert.equal(sender.progressTimer, null);
    assert.equal(sender.isInterruptedNeedingReconnect(), true);
    assert.equal(resumeRequestCount, 1);

    // 在首次探询超时前接收方上线并连续触发 3 次唤醒 -> 必须合并为仅 1 次补问！
    receiverOnline = true;
    sender.probeAfterReconnect();
    sender.probeAfterReconnect();
    sender.probeAfterReconnect();

    for (let i = 0; i < 150 && (!senderDone || !receiverDone); i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.equal(senderDone, true);
    assert.equal(receiverDone, true);
    assert.equal(resumeRequestCount, 2); // 首次探询 + 合并后的 1 次补问
    assert.equal(uploadCalls.length, 1);
    assert.equal(uploadCalls[0].offset, 32754);
    assert.equal(uploadCalls[0].bytes, 4000);
    assert.equal(sha256(saveDir.files.get("coalesce.bin").getBytes()), sha256(f0));
  });

  it("第四轮-2.3：旧超时异步查询晚于有效回执或取消返回时，绝不回退为待确认、不重复上传、不重启已取消会话", async () => {
    const f0 = crypto.randomBytes(10000);
    const files = [{ file: makeFakeFile("stale_probe.bin", f0), relativePath: null }];
    const filesMeta = [
      { name: "stale_probe.bin", relative_path: null, size: f0.byteLength, mime: "application/octet-stream" },
    ];

    // 1. 旧超时查询挂起期间收到有效 resume_ack 并启动中继 -> 迟到查询返回后不能改回 unconfirmed 或重复上传
    let resolveStaleCheck;
    let checkCallCount = 0;
    const statuses = [];
    const uploadCalls = [];
    let releaseUpload;
    const uploadDeferred = new Promise((resolve) => {
      releaseUpload = resolve;
    });

    const senderA = new PeerTransferSession({
      sessionId: "sess-r4-stale-ack",
      role: "sender",
      peerId: "peer-rx",
      files,
      filesMeta,
      relayEnabled: true,
      resumeAckTimeoutMs: 25,
      checkServerResultFn: () => {
        checkCallCount += 1;
        if (checkCallCount === 1) return Promise.resolve({ status: "accepted" });
        return new Promise((resolve) => {
          resolveStaleCheck = resolve;
        });
      },
      uploadRelayFileFn: async (args) => {
        uploadCalls.push(args);
        await uploadDeferred;
      },
      sendSignal: () => true,
      onUpdate: (info) => statuses.push(info.status),
    });

    senderA.channelGeneration = 1;
    senderA.hasSentAnyFrame = true;
    await senderA.reconcileAfterDisconnect(1, "drop");
    const probeGen = senderA.channelGeneration;

    // 等待超时回调进入 checkServerResultFn（第 2 次调用挂起）
    for (let i = 0; i < 40 && !resolveStaleCheck; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(resolveStaleCheck);

    // 此时有效 resume_ack 到达，立即启动中继上传
    const ackPromise = senderA.handleResumeAck({
      generation: probeGen,
      fileIndex: 0,
      offset: 4000,
      committedFiles: [],
      allCommitted: false,
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(uploadCalls.length, 1);

    // 迟到的旧超时查询此时返回 accepted -> 必须被 activeProbeToken 忽略
    resolveStaleCheck({ status: "accepted" });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(statuses[statuses.length - 1], "transferring");
    assert.equal(uploadCalls.length, 1);

    releaseUpload();
    await ackPromise;

    // 2. 旧超时查询挂起期间用户取消 -> 迟到查询返回后不能重启会话或上传
    let resolveCancelCheck;
    let cancelCheckCount = 0;
    const uploadCallsB = [];
    const senderB = new PeerTransferSession({
      sessionId: "sess-r4-stale-cancel",
      role: "sender",
      peerId: "peer-rx",
      files,
      filesMeta,
      relayEnabled: true,
      resumeAckTimeoutMs: 25,
      checkServerResultFn: () => {
        cancelCheckCount += 1;
        if (cancelCheckCount === 1) return Promise.resolve({ status: "accepted" });
        return new Promise((resolve) => {
          resolveCancelCheck = resolve;
        });
      },
      uploadRelayFileFn: async (args) => uploadCallsB.push(args),
      sendSignal: () => true,
    });

    senderB.channelGeneration = 1;
    senderB.hasSentAnyFrame = true;
    await senderB.reconcileAfterDisconnect(1, "drop");
    for (let i = 0; i < 40 && !resolveCancelCheck; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    senderB.cancel(true);
    resolveCancelCheck({ status: "accepted" });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(senderB.cancelled, true);
    assert.equal(uploadCallsB.length, 0);
  });

  it("第四轮-3：末个写入器关闭期间服务端先裁定取消仍准确标记本地已保存；自动查询发现 record_saved=false 经 onServerResult 透传", async () => {
    // 1. 末个文件关闭期间服务端先确认取消：关闭成功后仍应触发 onLocalFilesCommitted(saved)，且不发 transfer:complete
    let releaseClose;
    const closeGate = new Promise((resolve) => {
      releaseClose = resolve;
    });
    const slowDir = {
      kind: "directory",
      name: "slow-dir",
      async getDirectoryHandle() {
        const err = new Error("NotFoundError");
        err.name = "NotFoundError";
        throw err;
      },
      async getFileHandle(name, { create = false } = {}) {
        if (!create) {
          const err = new Error("NotFoundError");
          err.name = "NotFoundError";
          throw err;
        }
        return {
          kind: "file",
          name,
          async createWritable() {
            return {
              async write() {},
              async close() {
                await closeGate;
              },
              async abort() {},
            };
          },
        };
      },
    };

    const committedEvents = [];
    const rxSignals = [];
    const receiver = new PeerTransferSession({
      sessionId: "sess-r4-close-race",
      role: "receiver",
      peerId: "peer-tx",
      filesMeta: [{ name: "slow.bin", relative_path: null, size: 0, mime: "application/octet-stream" }],
      saveTarget: { kind: "directory", handle: slowDir },
      sendSignal: (m) => rxSignals.push(m),
      onLocalFilesCommitted: (evt) => committedEvents.push(evt),
    });

    receiver.channelGeneration = 1;
    receiver.enqueueDataMarker({ type: "file-start", fileIndex: 0 }, 1);
    receiver.enqueueDataMarker({ type: "file-end", fileIndex: 0 }, 1);
    await new Promise((r) => setTimeout(r, 15));

    // 关闭尚未完成前，服务端已先确认取消
    receiver.handleAuthoritativeResult({ sessionId: "sess-r4-close-race", status: "cancelled" });
    assert.equal(committedEvents.length, 0);

    // 随后磁盘关闭成功：本地文件事实准确标记为 saved，且不发 transfer:complete
    releaseClose();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(committedEvents.length, 1);
    assert.equal(committedEvents[0].localFileState, "saved");
    assert.equal(
      rxSignals.some((m) => m.type === "transfer:complete"),
      false
    );

    // 2. 屏蔽终态推送，仅由自动探询查询发现 cancelled 且 record_saved=false -> 经 onServerResult 透传给 Store
    const serverResults = [];
    const sender = new PeerTransferSession({
      sessionId: "sess-r4-poll-recfail",
      role: "sender",
      peerId: "peer-rx",
      files: [{ file: makeFakeFile("a.bin", new Uint8Array(10)), relativePath: null }],
      filesMeta: [{ name: "a.bin", relative_path: null, size: 10, mime: "application/octet-stream" }],
      checkServerResultFn: async () => ({
        session_id: "sess-r4-poll-recfail",
        status: "cancelled",
        transport_mode: 10,
        record_saved: false,
      }),
      onServerResult: (normalized) => {
        serverResults.push(normalized);
        sender.handleAuthoritativeResult(normalized);
      },
      sendSignal: () => true,
    });

    sender.channelGeneration = 1;
    sender.hasSentAnyFrame = true;
    await sender.reconcileAfterDisconnect(1, "drop");

    assert.equal(serverResults.length, 1);
    assert.equal(serverResults[0].status, "cancelled");
    assert.equal(serverResults[0].recordSaved, false);
    assert.match(serverResults[0].recordError, /历史记录尚未写入/);
  });

  it("第五轮-3：所有文件已提交唯独丢 session-end 且 P2P+双方 WS 断开、发送方探询先超时，接收方上线补报后零中继上传完成", async () => {
    const f0 = crypto.randomBytes(45000);
    const files = [{ file: makeFakeFile("r5_no_session_end.bin", f0), relativePath: null }];
    const filesMeta = [
      { name: "r5_no_session_end.bin", relative_path: null, size: f0.byteLength, mime: "application/octet-stream" },
    ];
    const saveDir = createMemoryDirHandle();
    const { uploadRelayFileFn, fetchFn, uploadCalls } = createRelayPair();

    let serverStatus = "accepted";
    let serverCompleteCount = 0;
    let senderOnline = true;
    let receiverOnline = true;
    const rxPendingReports = [];
    const senderStatuses = [];
    const receiverStatuses = [];
    let sender;
    let receiver;
    let senderDone = false;
    let receiverDone = false;

    const deliverAuthoritative = (status) => {
      const payload = {
        sessionId: "sess-r5-item3-timeout",
        status,
        transportMode: TRANSPORT_MODE.P2P_WEBRTC,
        deliveryMode: "saved",
        avgSpeedBps: 1024,
        recordSaved: true,
      };
      if (senderOnline) sender.handleAuthoritativeResult(payload);
      if (receiverOnline) receiver.handleAuthoritativeResult(payload);
    };

    const sendFromSender = (msg) => {
      if (!senderOnline) return false;
      if (!receiverOnline) return true;
      queueMicrotask(() => {
        if (msg.type === "transfer:resume_request") receiver.handleResumeRequest(msg);
        else if (msg.type === "relay:ready") receiver.receiveFromRelay(msg);
      });
      return true;
    };

    const sendFromReceiver = (msg) => {
      if (!receiverOnline) return false;
      if (msg.type === "transfer:complete") {
        serverCompleteCount += 1;
        serverStatus = "completed";
        queueMicrotask(() => deliverAuthoritative("completed"));
        return true;
      }
      if (!senderOnline) return true;
      queueMicrotask(() => {
        if (msg.type === "relay:request") sender.probeAfterReconnect();
        else if (msg.type === "transfer:resume_ack") sender.handleResumeAck(msg);
      });
      return true;
    };

    sender = new PeerTransferSession({
      sessionId: "sess-r5-item3-timeout",
      role: "sender",
      peerId: "peer-rx",
      files,
      filesMeta,
      relayEnabled: true,
      resumeAckTimeoutMs: 30,
      ackTimeoutMs: 30,
      uploadRelayFileFn,
      checkServerResultFn: async () => ({
        status: serverStatus,
        transport_mode: 10,
        delivery_mode: "saved",
        record_saved: true,
      }),
      sendSignal: sendFromSender,
      onUpdate: (info) => senderStatuses.push(info.status),
      onComplete: () => {
        senderDone = true;
      },
      onError: (e) => assert.fail(`sender error: ${e}`),
    });

    receiver = new PeerTransferSession({
      sessionId: "sess-r5-item3-timeout",
      role: "receiver",
      peerId: "peer-tx",
      filesMeta,
      saveTarget: { kind: "directory", handle: saveDir },
      relayEnabled: true,
      fetchFn,
      sendSignal: sendFromReceiver,
      onPendingReport: (r) => rxPendingReports.push(r),
      onUpdate: (info) => receiverStatuses.push(info.status),
      onComplete: () => {
        receiverDone = true;
      },
      onError: (e) => assert.fail(`receiver error: ${e}`),
    });

    let p2pPair;
    p2pPair = attachP2PPair(sender, receiver, (data) => {
      if (typeof data === "string") {
        const parsed = JSON.parse(data);
        if (parsed.type === "session-end") {
          // 仅丢弃 session-end，并在 file-end 写入落盘关闭后断开 P2P 和双方 WS
          setTimeout(() => {
            senderOnline = false;
            receiverOnline = false;
            p2pPair.dataTx.close();
            p2pPair.dataRx.close();
          }, 25);
          return "drop";
        }
      }
      return "pass";
    });

    sender.tryBeginP2PSending(1);

    // 等待 file-end 落盘且 P2P/WS 均已断开
    for (let i = 0; i < 60 && rxPendingReports.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(rxPendingReports.length, 1);
    assert.equal(rxPendingReports[0].type, "transfer:complete");

    // 发送方先上线，探询在接收方离线期间全部超时进入 unconfirmed
    senderOnline = true;
    sender.probeAfterReconnect();
    for (let i = 0; i < 60 && senderStatuses[senderStatuses.length - 1] !== "unconfirmed"; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(senderStatuses[senderStatuses.length - 1], "unconfirmed");
    assert.equal(uploadCalls.length, 0);

    // 接收方随后上线，回放已保存的 transfer:complete 待报回执
    receiverOnline = true;
    sendFromReceiver(rxPendingReports[0]);
    for (let i = 0; i < 60 && !senderDone; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.equal(senderDone, true);
    assert.equal(receiverDone, true);
    assert.equal(serverCompleteCount, 1);
    assert.equal(uploadCalls.length, 0);
    assert.equal(saveDir.files.get("r5_no_session_end.bin").closeCalls, 1);
    assert.equal(sha256(saveDir.files.get("r5_no_session_end.bin").getBytes()), sha256(f0));
  });

  it("第五轮-3 变体：末次关闭在 P2P 断线后成功、关闭失败、以及取消先获裁定三种分支均正确收敛", async () => {
    function makeControlledDir({ failClose = false } = {}) {
      let releaseClose;
      const closeGate = new Promise((r) => {
        releaseClose = r;
      });
      let closeCalls = 0;
      return {
        releaseClose: () => releaseClose(),
        getCloseCalls: () => closeCalls,
        handle: {
          kind: "directory",
          name: "ctrl-dir",
          async getDirectoryHandle() {
            const e = new Error("NotFoundError");
            e.name = "NotFoundError";
            throw e;
          },
          async getFileHandle(name, { create = false } = {}) {
            if (!create) {
              const e = new Error("NotFoundError");
              e.name = "NotFoundError";
              throw e;
            }
            return {
              kind: "file",
              name,
              async createWritable() {
                return {
                  async write() {},
                  async close() {
                    await closeGate;
                    closeCalls += 1;
                    if (failClose) throw new Error("磁盘 IO 写盘失败");
                  },
                  async abort() {},
                };
              },
            };
          },
        },
      };
    }

    // 变体 A：末次关闭在断线后才成功 -> 自动排队 transfer:complete，零中继上传
    const ctrlA = makeControlledDir();
    const reportsA = [];
    const rxA = new PeerTransferSession({
      sessionId: "sess-r5-3a",
      role: "receiver",
      peerId: "peer-tx",
      filesMeta: [{ name: "a.bin", relative_path: null, size: 0, mime: "application/octet-stream" }],
      saveTarget: { kind: "directory", handle: ctrlA.handle },
      sendSignal: () => false,
      onPendingReport: (r) => reportsA.push(r),
    });
    const [dcA] = createFakeChannelPair();
    rxA.channelGeneration = 1;
    rxA.dataChannel = dcA;
    rxA.setupDataChannel(dcA, 1);
    rxA.enqueueDataMarker({ type: "file-start", fileIndex: 0 }, 1);
    rxA.enqueueDataMarker({ type: "file-end", fileIndex: 0 }, 1);
    await new Promise((r) => setTimeout(r, 15));
    // P2P 断开时 writer.close() 尚在挂起
    dcA.close();
    assert.equal(reportsA.length, 0);
    ctrlA.releaseClose();
    for (let i = 0; i < 40 && reportsA.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(reportsA.length, 1);
    assert.equal(reportsA[0].type, "transfer:complete");
    assert.equal(ctrlA.getCloseCalls(), 1);

    // 变体 B：末次关闭在断线后失败 -> 只能排队 transfer:fail，绝不发 transfer:complete
    const ctrlB = makeControlledDir({ failClose: true });
    const reportsB = [];
    const rxB = new PeerTransferSession({
      sessionId: "sess-r5-3b",
      role: "receiver",
      peerId: "peer-tx",
      filesMeta: [{ name: "b.bin", relative_path: null, size: 0, mime: "application/octet-stream" }],
      saveTarget: { kind: "directory", handle: ctrlB.handle },
      sendSignal: () => false,
      onPendingReport: (r) => reportsB.push(r),
      onError: () => {},
    });
    const [dcB] = createFakeChannelPair();
    rxB.channelGeneration = 1;
    rxB.dataChannel = dcB;
    rxB.setupDataChannel(dcB, 1);
    rxB.enqueueDataMarker({ type: "file-start", fileIndex: 0 }, 1);
    rxB.enqueueDataMarker({ type: "file-end", fileIndex: 0 }, 1);
    await new Promise((r) => setTimeout(r, 15));
    dcB.close();
    ctrlB.releaseClose();
    for (let i = 0; i < 40 && reportsB.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(reportsB.length, 1);
    assert.equal(reportsB[0].type, "transfer:fail");

    // 变体 C：断线且关闭挂起期间服务端先裁定取消 -> 不排队 transfer:complete，本地文件事实准确标记为 saved
    const ctrlC = makeControlledDir();
    const reportsC = [];
    const committedC = [];
    const rxC = new PeerTransferSession({
      sessionId: "sess-r5-3c",
      role: "receiver",
      peerId: "peer-tx",
      filesMeta: [{ name: "c.bin", relative_path: null, size: 0, mime: "application/octet-stream" }],
      saveTarget: { kind: "directory", handle: ctrlC.handle },
      sendSignal: () => true,
      onPendingReport: (r) => reportsC.push(r),
      onLocalFilesCommitted: (e) => committedC.push(e),
    });
    const [dcC] = createFakeChannelPair();
    rxC.channelGeneration = 1;
    rxC.dataChannel = dcC;
    rxC.setupDataChannel(dcC, 1);
    rxC.enqueueDataMarker({ type: "file-start", fileIndex: 0 }, 1);
    rxC.enqueueDataMarker({ type: "file-end", fileIndex: 0 }, 1);
    await new Promise((r) => setTimeout(r, 15));
    dcC.close();
    rxC.handleAuthoritativeResult({ sessionId: "sess-r5-3c", status: "cancelled" });
    ctrlC.releaseClose();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(reportsC.length, 0);
    assert.equal(committedC.length, 1);
    assert.equal(committedC[0].localFileState, "saved");
  });

  it("第五轮-4：file-start 挂起写入器创建期间断开数据通道，放行后跨过两个 150ms 周期仍保持重连态不涨字节，恢复后复用原写入器且哈希一致", async () => {
    const payload = crypto.randomBytes(20000);
    const files = [{ file: makeFakeFile("r5_writer_race.bin", payload), relativePath: null }];
    const filesMeta = [
      { name: "r5_writer_race.bin", relative_path: null, size: payload.byteLength, mime: "application/octet-stream" },
    ];
    const saveDir = createMemoryDirHandle();
    const { uploadRelayFileFn, fetchFn, uploadCalls } = createRelayPair();

    let releaseWriterCreate;
    let createWriterCalls = 0;
    const rxProgressEvents = [];
    let receiverDone = false;
    let senderDone = false;
    let sender;
    let receiver;

    const customCreateFileWriter = async (args) => {
      createWriterCalls += 1;
      if (createWriterCalls === 1) {
        await new Promise((resolve) => {
          releaseWriterCreate = resolve;
        });
      }
      return createFileWriter(args);
    };

    const routeSignal = (msg) => {
      queueMicrotask(() => {
        if (msg.type === "transfer:resume_request") receiver.handleResumeRequest(msg);
        else if (msg.type === "transfer:resume_ack") sender.handleResumeAck(msg);
        else if (msg.type === "relay:ready") receiver.receiveFromRelay(msg);
        else if (msg.type === "transfer:complete") {
          sender.handleAuthoritativeResult({
            sessionId: msg.sessionId,
            status: "completed",
            deliveryMode: msg.deliveryMode,
            transportMode: msg.transportMode,
            avgSpeedBps: msg.avgSpeedBps,
          });
        }
      });
      return true;
    };

    sender = new PeerTransferSession({
      sessionId: "sess-r5-item4-writer",
      role: "sender",
      peerId: "peer-rx",
      files,
      filesMeta,
      relayEnabled: true,
      uploadRelayFileFn,
      checkServerResultFn: async () => ({ status: "accepted" }),
      sendSignal: routeSignal,
      onComplete: () => {
        senderDone = true;
      },
      onError: (e) => assert.fail(`sender error: ${e}`),
    });

    receiver = new PeerTransferSession({
      sessionId: "sess-r5-item4-writer",
      role: "receiver",
      peerId: "peer-tx",
      filesMeta,
      saveTarget: { kind: "directory", handle: saveDir },
      relayEnabled: true,
      createFileWriterFn: customCreateFileWriter,
      fetchFn,
      sendSignal: routeSignal,
      onUpdate: (info) => rxProgressEvents.push({ status: info.status, bytes: info.transferredBytes }),
      onComplete: () => {
        receiverDone = true;
      },
      onError: (e) => assert.fail(`receiver error: ${e}`),
    });

    const [dcRx] = createFakeChannelPair();
    receiver.channelGeneration = 1;
    receiver.dataChannel = dcRx;
    receiver.setupDataChannel(dcRx, 1);

    // 触发 file-start，写入器创建被挂起
    receiver.enqueueDataMarker({ type: "file-start", fileIndex: 0 }, 1);
    for (let i = 0; i < 40 && !releaseWriterCreate; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(releaseWriterCreate);

    // 在写入器创建完成前断开数据通道，随后放行创建
    dcRx.close();
    releaseWriterCreate();
    // 跨过至少两个 150ms 进度周期（360ms）
    await new Promise((r) => setTimeout(r, 380));

    assert.ok(rxProgressEvents.length > 0);
    assert.equal(
      rxProgressEvents.every((e) => e.status === "reconnecting" && e.bytes === 0),
      true
    );
    assert.equal(receiver.progressTimer, null);
    assert.ok(receiver.activeWriter && receiver.activeWriter.isUsable());

    // 恢复：发送方发起断点核对，接收方复用原写入器从中继补齐完整内容
    sender.channelGeneration = 1;
    sender.hasSentAnyFrame = true;
    await sender.reconcileAfterDisconnect(1, "recover");

    for (let i = 0; i < 80 && (!senderDone || !receiverDone); i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(senderDone, true);
    assert.equal(receiverDone, true);
    assert.equal(createWriterCalls, 1);
    assert.equal(uploadCalls.length, 1);
    assert.equal(uploadCalls[0].offset, 0);
    assert.equal(sha256(saveDir.files.get("r5_writer_race.bin").getBytes()), sha256(payload));
  });
});
