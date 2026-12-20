import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createPinia, setActivePinia } from "pinia";
import { ref, watch, nextTick } from "vue";
import { BLOB_SAFE_LIMIT_BYTES, resolveReceiveStoragePlan } from "../src/utils/transfer/file_writer.js";

const SRC_ROOT = path.resolve(process.cwd(), "src");

// 注册测试专用 ESM 钩子，将 @/ 别名映射到真实 src/，仅桩化网络请求与 UI 提示，直接运行真实 src/store/transfer.js
const loaderSource = `
import path from "node:path";
import { pathToFileURL } from "node:url";

const SRC_ROOT = ${JSON.stringify(SRC_ROOT)};

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "element-plus") {
    return { url: "test-mock:element-plus", shortCircuit: true };
  }
  if (specifier === "@/request/api/device") {
    return { url: "test-mock:api-device", shortCircuit: true };
  }
  if (specifier === "@/request/api/room") {
    return { url: "test-mock:api-room", shortCircuit: true };
  }
  if (specifier === "@/request/api/record") {
    return { url: "test-mock:api-record", shortCircuit: true };
  }
  if (specifier === "@/utils/transfer/media_preview") {
    return { url: "test-mock:media-preview", shortCircuit: true };
  }
  if (specifier.startsWith("@/")) {
    const rel = specifier.slice(2);
    const base = path.join(SRC_ROOT, rel);
    const full = base.endsWith(".js") ? base : base + ".js";
    return { url: pathToFileURL(full).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url === "test-mock:element-plus") {
    return {
      format: "module",
      shortCircuit: true,
      source: \`
        export const ElMessage = {
          success: (...a) => globalThis.__testHarness?.messages.push(["success", ...a]),
          warning: (...a) => globalThis.__testHarness?.messages.push(["warning", ...a]),
          error: (...a) => globalThis.__testHarness?.messages.push(["error", ...a]),
          info: (...a) => globalThis.__testHarness?.messages.push(["info", ...a]),
        };
      \`,
    };
  }
  if (url === "test-mock:api-device") {
    return {
      format: "module",
      shortCircuit: true,
      source: \`
        export async function registerDevice() {
          return globalThis.__testHarness.registerDevice();
        }
        export async function getClientConfig() {
          return globalThis.__testHarness.getClientConfig();
        }
        export async function updateDeviceNickname(p) { return { nickname: p.nickname }; }
      \`,
    };
  }
  if (url === "test-mock:api-room") {
    return {
      format: "module",
      shortCircuit: true,
      source: \`
        export async function createRoom() { return {}; }
        export async function joinRoom() { return {}; }
        export async function leaveRoom() { return {}; }
        export async function closeRoom() { return {}; }
      \`,
    };
  }
  if (url === "test-mock:api-record") {
    return {
      format: "module",
      shortCircuit: true,
      source: \`
        export async function getSessionResult(sessionId, opts) {
          return globalThis.__testHarness.getSessionResult(sessionId, opts);
        }
        export async function saveTransferRecord(payload) {
          return globalThis.__testHarness.saveTransferRecord(payload);
        }
      \`,
    };
  }
  if (url === "test-mock:media-preview") {
    return {
      format: "module",
      shortCircuit: true,
      source: "export async function generateMediaPreviews() { return []; }",
    };
  }
  return nextLoad(url, context);
}
`;

register(`data:text/javascript;base64,${Buffer.from(loaderSource, "utf8").toString("base64")}`, pathToFileURL("./"));

function createFakeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    clear: () => map.clear(),
  };
}

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  constructor(url) {
    this.url = url;
    this.readyState = FakeWebSocket.CONNECTING;
    this.sent = [];
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    globalThis.__testHarness.sockets.push(this);
  }

  open() {
    this.readyState = FakeWebSocket.OPEN;
    if (this.onopen) this.onopen();
  }

  receive(obj) {
    if (this.onmessage) {
      this.onmessage({ data: JSON.stringify(obj) });
    }
  }

  send(raw) {
    if (this.readyState !== FakeWebSocket.OPEN) {
      throw new Error("Socket not open");
    }
    this.sent.push(JSON.parse(raw));
  }

  close(code = 1006, reason = "") {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    if (this.onclose) this.onclose({ code, reason });
  }
}

class FakeRTCPeerConnection {
  constructor() {
    this.localDescription = null;
    this.remoteDescription = null;
    this.connectionState = "new";
    this.onicecandidate = null;
    this.ondatachannel = null;
    this.onconnectionstatechange = null;
    this.channels = [];
    globalThis.__testHarness.peerConnections.push(this);
  }
  createDataChannel(label) {
    const ch = {
      label,
      readyState: "connecting",
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      onopen: null,
      onmessage: null,
      onclose: null,
      send() {},
      close() {
        this.readyState = "closed";
      },
    };
    this.channels.push(ch);
    return ch;
  }
  async createOffer() {
    return { type: "offer", sdp: "v=0-fake-offer" };
  }
  async createAnswer() {
    return { type: "answer", sdp: "v=0-fake-answer" };
  }
  async setLocalDescription(desc) {
    this.localDescription = desc;
  }
  async setRemoteDescription(desc) {
    this.remoteDescription = desc;
  }
  async addIceCandidate() {}
  close() {
    this.connectionState = "closed";
  }
}

function makeFakeFile(name, size) {
  const bytes = new Uint8Array(size).fill(42);
  return {
    name,
    size,
    type: "application/octet-stream",
    slice(start = 0, end = size) {
      const sub = bytes.subarray(start, end);
      return {
        async arrayBuffer() {
          return sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength);
        },
      };
    },
    async arrayBuffer() {
      return bytes.buffer.slice(0);
    },
  };
}

let useTransferStore;

describe("第五轮-1/2/4：真实 TransferStore 断线接受、发送方重连启动与收件弹窗竞态测试", () => {
  let prevGlobals;
  let prevNavDesc;

  beforeEach(async () => {
    prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    prevGlobals = {
      window: globalThis.window,
      localStorage: globalThis.localStorage,
      sessionStorage: globalThis.sessionStorage,
      WebSocket: globalThis.WebSocket,
      RTCPeerConnection: globalThis.RTCPeerConnection,
      RTCSessionDescription: globalThis.RTCSessionDescription,
      RTCIceCandidate: globalThis.RTCIceCandidate,
    };

    globalThis.__testHarness = {
      sockets: [],
      peerConnections: [],
      messages: [],
      registerDevice: async () => ({ id: "dev-self-1111", nickname: "SelfPC", last_ip: "192.168.1.10" }),
      getClientConfig: async () => ({ discovery_scope: "global", ice_servers: [], relay_enabled: true }),
      getSessionResult: async () => ({ status: "pending" }),
      saveTransferRecord: async () => ({}),
    };

    globalThis.localStorage = createFakeStorage();
    globalThis.sessionStorage = createFakeStorage();
    globalThis.window = {
      location: { protocol: "https:", host: "localhost" },
      isSecureContext: true,
      matchMedia: () => ({ matches: false }),
    };
    Object.defineProperty(globalThis, "navigator", {
      value: { userAgent: "Mozilla/5.0 Chrome/130.0" },
      configurable: true,
    });
    globalThis.WebSocket = FakeWebSocket;
    globalThis.RTCPeerConnection = FakeRTCPeerConnection;
    globalThis.RTCSessionDescription = function (d) {
      return d;
    };
    globalThis.RTCIceCandidate = function (c) {
      return c;
    };

    setActivePinia(createPinia());
    if (!useTransferStore) {
      ({ useTransferStore } = await import("../src/store/transfer.js"));
    }
  });

  afterEach(() => {
    if (useTransferStore) {
      const store = useTransferStore();
      store.cleanup();
    }
    if (prevNavDesc) {
      Object.defineProperty(globalThis, "navigator", prevNavDesc);
    } else {
      delete globalThis.navigator;
    }
    for (const [k, v] of Object.entries(prevGlobals)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
    delete globalThis.__testHarness;
  });

  async function initConnectedStore(store) {
    await store.init();
    const ws = globalThis.__testHarness.sockets.at(-1);
    ws.open();
    ws.receive({ type: "welcome", device: { id: "dev-self-1111", nickname: "SelfPC" }, room: null });
    return ws;
  }

  it("第五轮-1a：接受前最后一次 GET 返回 pending 时 WS 已断 -> 保留邀请、不建失败任务、待报队列无 transfer:fail", async () => {
    const store = useTransferStore();
    const ws = await initConnectedStore(store);

    ws.receive({
      type: "transfer:request",
      sessionId: "sess-r5-accept-drop",
      from: "dev-sender-9999",
      fromDevice: { id: "dev-sender-9999", nickname: "SenderPC", ip: "192.168.1.20" },
      filesMeta: [{ name: "a.txt", size: 128, mime: "text/plain" }],
      previews: [],
      transferType: 10,
      totalBytes: 128,
    });
    assert.equal(store.incomingRequest.sessionId, "sess-r5-accept-drop");

    let releaseGet;
    globalThis.__testHarness.getSessionResult = () =>
      new Promise((resolve) => {
        releaseGet = resolve;
      });

    const acceptPromise = store.acceptIncomingRequest({ choosePath: false });
    for (let i = 0; i < 20 && !releaseGet; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(releaseGet);

    // 关键时序：在 GET 响应到达浏览器前断开接收方 WS，再放行 pending 响应
    ws.close(1006, "network_drop");
    releaseGet({ status: "pending" });

    await assert.rejects(() => acceptPromise, /信令连接已中断/);

    // 邀请必须保留，任务列表为空，sessionStorage 待报队列绝对不能有 transfer:fail
    assert.equal(store.incomingRequest.sessionId, "sess-r5-accept-drop");
    assert.equal(store.incomingVerifyStatus, "offline");
    assert.equal(store.tasks.length, 0);
    assert.equal(globalThis.sessionStorage.getItem("lan_pending_receipts"), null);
  });

  it("第五轮-1b：accept 入发送队列返回 true 后立即断线 -> 服务端未收到(pending)与已收到(accepted)两种情况均重连恢复且只建一个接收会话", async () => {
    for (const serverStateAfterDrop of ["pending", "accepted"]) {
      globalThis.sessionStorage.clear();
      setActivePinia(createPinia());
      const store = useTransferStore();
      const ws1 = await initConnectedStore(store);
      const sid = `sess-r5-queued-${serverStateAfterDrop}`;

      ws1.receive({
        type: "transfer:request",
        sessionId: sid,
        from: "dev-sender-9999",
        fromDevice: { id: "dev-sender-9999", nickname: "SenderPC", ip: "192.168.1.20" },
        filesMeta: [{ name: "b.txt", size: 64, mime: "text/plain" }],
        previews: [],
        transferType: 10,
        totalBytes: 64,
      });

      globalThis.__testHarness.getSessionResult = async () => ({ status: "pending" });
      await store.acceptIncomingRequest({ choosePath: false });
      assert.equal(store.incomingRequest, null);
      assert.equal(store.tasks.length, 1);
      assert.equal(ws1.sent.filter((m) => m.type === "transfer:accept" && m.sessionId === sid).length, 1);

      // send() 返回 true 后立即断线
      ws1.close(1006, "drop_after_send");

      // 重连后服务端分别返回 pending（首次丢包）或 accepted（服务端已收到）
      globalThis.__testHarness.getSessionResult = async () => ({ status: serverStateAfterDrop });
      ws1.open();
      ws1.receive({ type: "welcome", device: { id: "dev-self-1111", nickname: "SelfPC" }, room: null });
      await new Promise((r) => setTimeout(r, 20));

      // 两种情况均应复用同一接收任务并重发一次 transfer:accept 唤醒发送方，且只存在 1 个任务
      assert.equal(store.tasks.length, 1);
      assert.equal(ws1.sent.filter((m) => m.type === "transfer:accept" && m.sessionId === sid).length, 2);

      // 发送方收到后发来 rtc:offer -> 原接收器直接接管，只建 1 个 RTCPeerConnection
      const pcBefore = globalThis.__testHarness.peerConnections.length;
      ws1.receive({ type: "rtc:offer", sessionId: sid, from: "dev-sender-9999", sdp: { type: "offer", sdp: "v=0" } });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(globalThis.__testHarness.peerConnections.length - pcBefore, 1);

      store.cleanup();
      globalThis.sessionStorage.clear();
    }
  });

  it("第五轮-2：发送方离线错过 accept 后重连自动启动（交错竞态仅启动一次；本机取消不启动；接收方暂时离线则等其上线后启动）", async () => {
    // 场景 A：发送方离线 -> 接收方接受 -> 发送方重连，welcome 查询与迟到 WS transfer:accept 交错 -> 严格只建 1 个发送会话
    const storeA = useTransferStore();
    const wsA = await initConnectedStore(storeA);
    const peer = { id: "dev-rx-2222", nickname: "RxPC", ip: "192.168.1.30" };
    wsA.receive({ type: "peers:update", peers: [peer] });

    await storeA.sendFilesToPeer(peer, [{ file: makeFakeFile("r5.bin", 1024), relativePath: null }]);
    const sidA = storeA.tasks[0].sessionId;
    assert.equal(storeA.tasks[0].status, "waiting");

    wsA.close(1006, "sender_offline");

    let releaseQueryA;
    globalThis.__testHarness.getSessionResult = () =>
      new Promise((resolve) => {
        releaseQueryA = resolve;
      });

    wsA.open();
    wsA.receive({ type: "welcome", device: { id: "dev-self-1111", nickname: "SelfPC" }, room: null });
    wsA.receive({ type: "peers:update", peers: [peer] });
    for (let i = 0; i < 20 && !releaseQueryA; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(releaseQueryA);

    // 迟到的 WS transfer:accept 与挂起中的 welcome 查询几乎同时到达
    const pcBeforeA = globalThis.__testHarness.peerConnections.length;
    wsA.receive({ type: "transfer:accept", sessionId: sidA, from: peer.id });
    releaseQueryA({ status: "accepted" });
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(globalThis.__testHarness.peerConnections.length - pcBeforeA, 1);
    assert.equal(storeA.tasks[0].status, "connecting");
    storeA.cleanup();

    // 场景 B：查询在途期间本机取消 -> 查询返回 accepted 绝不启动发送会话
    setActivePinia(createPinia());
    const storeB = useTransferStore();
    const wsB = await initConnectedStore(storeB);
    wsB.receive({ type: "peers:update", peers: [peer] });
    await storeB.sendFilesToPeer(peer, [{ file: makeFakeFile("cancel.bin", 512), relativePath: null }]);
    const sidB = storeB.tasks[0].sessionId;
    wsB.close(1006, "sender_offline");

    let releaseQueryB;
    globalThis.__testHarness.getSessionResult = () =>
      new Promise((resolve) => {
        releaseQueryB = resolve;
      });
    wsB.open();
    wsB.receive({ type: "welcome", device: { id: "dev-self-1111", nickname: "SelfPC" }, room: null });
    wsB.receive({ type: "peers:update", peers: [peer] });
    for (let i = 0; i < 20 && !releaseQueryB; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const pcBeforeB = globalThis.__testHarness.peerConnections.length;
    storeB.cancelTask(sidB);
    releaseQueryB({ status: "accepted" });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(globalThis.__testHarness.peerConnections.length, pcBeforeB);
    assert.equal(storeB.tasks[0].status, "cancelled");
    storeB.cleanup();

    // 场景 C：发送方回来时接收方暂时离线 -> 暂不发起 offer；待接收方重新出现在 peers:update 后自动启动且仅启动 1 次
    setActivePinia(createPinia());
    const storeC = useTransferStore();
    const wsC = await initConnectedStore(storeC);
    wsC.receive({ type: "peers:update", peers: [peer] });
    await storeC.sendFilesToPeer(peer, [{ file: makeFakeFile("wait_rx.bin", 512), relativePath: null }]);
    const sidC = storeC.tasks[0].sessionId;
    wsC.close(1006, "sender_offline");

    globalThis.__testHarness.getSessionResult = async () => ({ status: "accepted" });
    const pcBeforeC = globalThis.__testHarness.peerConnections.length;
    wsC.open();
    wsC.receive({ type: "welcome", device: { id: "dev-self-1111", nickname: "SelfPC" }, room: null });
    // 此时接收方也离线（peers 为空）
    wsC.receive({ type: "peers:update", peers: [] });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(globalThis.__testHarness.peerConnections.length, pcBeforeC);
    assert.equal(storeC.tasks[0].status, "connecting");

    // 接收方随后上线，peers:update 与重复 transfer:accept 交错 -> 严格启动 1 次
    wsC.receive({ type: "peers:update", peers: [peer] });
    wsC.receive({ type: "transfer:accept", sessionId: sidC, from: peer.id });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(globalThis.__testHarness.peerConnections.length - pcBeforeC, 1);
    storeC.cleanup();
  });

  it("第五轮-4：收件弹窗旧大文件异步检查晚于新小文件返回时，不覆盖新邀请 defaultPlan（含模拟手机无桌面选址）", async () => {
    // 模拟无桌面选址能力的手机端（hasFsAccess=false, hasOpfs=true 但探测失败 -> 大文件禁止、小文件允许）
    const mobileCap = { isMobile: true, isWeChat: false, isSecureContext: true, hasFsAccess: false, hasOpfs: true };
    const request = ref(null);
    const defaultPlan = ref(null);
    const accepting = ref(false);
    const dialogError = ref("");

    let resolveBigProbe;
    let resolveSmallProbe;
    let callIdx = 0;
    const controlledProbeOpfs = () => {
      callIdx += 1;
      if (callIdx === 1) {
        return new Promise((resolve) => {
          resolveBigProbe = resolve;
        });
      }
      return new Promise((resolve) => {
        resolveSmallProbe = resolve;
      });
    };

    // 与 IncomingDialog.vue 完全一致的 onCleanup + sessionId 保护逻辑
    const stop = watch(
      request,
      async (nextReq, _prevReq, onCleanup) => {
        let stale = false;
        onCleanup(() => {
          stale = true;
        });
        dialogError.value = "";
        defaultPlan.value = null;
        accepting.value = false;
        if (!nextReq) return;
        const targetSessionId = nextReq.sessionId;
        const plan = await resolveReceiveStoragePlan({
          filesMeta: nextReq.filesMeta,
          saveTarget: null,
          capability: mobileCap,
          probeOpfs: controlledProbeOpfs,
        });
        if (stale || !request.value || request.value.sessionId !== targetSessionId) {
          return;
        }
        defaultPlan.value = plan;
      },
      { immediate: true }
    );

    // 1. 先来旧大文件邀请（300 MiB）
    request.value = {
      sessionId: "inv-old-big",
      filesMeta: [{ name: "huge.iso", size: BLOB_SAFE_LIMIT_BYTES + 1024 * 1024 }],
    };
    await nextTick();
    assert.ok(resolveBigProbe);

    // 2. 在旧检查返回前切换为新小文件邀请（10 KiB）
    request.value = {
      sessionId: "inv-new-small",
      filesMeta: [{ name: "small.txt", size: 10240 }],
    };
    await nextTick();
    assert.ok(resolveSmallProbe);

    // 3. 新小文件先返回（OPFS 不可用但 <200MiB 允许 Blob 接收）
    resolveSmallProbe(false);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(defaultPlan.value.allowed, true);
    assert.equal(defaultPlan.value.tier, "blob");

    // 4. 旧大文件最后返回“不允许” -> 必须被 stale/sessionId 拦截，不覆盖新邀请
    resolveBigProbe(false);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(defaultPlan.value.allowed, true);
    assert.equal(defaultPlan.value.tier, "blob");

    // 模拟手机端唯一接收按钮的禁用表达式：!capability.hasFsAccess && Boolean(defaultPlan && !defaultPlan.allowed)
    const mobileAcceptDisabled = !mobileCap.hasFsAccess && Boolean(defaultPlan.value && !defaultPlan.value.allowed);
    assert.equal(mobileAcceptDisabled, false);

    stop();
  });

  it("手机相册多选图片返回时 WS 刚从后台断开 -> sendFilesToPeer 自动触发立即重连并在 welcome 后正常发出 transfer:request", async () => {
    const store = useTransferStore();
    const ws1 = await initConnectedStore(store);
    const peer = { id: "dev-pc-8888", nickname: "OfficePC", ip: "192.168.1.20" };
    ws1.receive({ type: "peers:update", peers: [peer] });

    // 模拟用户进入手机系统相册选多张图片期间，后台挂起导致 WS 断开
    ws1.close(1006, "mobile_background_suspend");
    assert.equal(store.wsStatus, "disconnected");

    const socketsBefore = globalThis.__testHarness.sockets.length;
    const sendPromise = store.sendFilesToPeer(peer, [
      { file: makeFakeFile("IMG_001.jpg", 2048), relativePath: null },
      { file: makeFakeFile("IMG_002.jpg", 4096), relativePath: null },
    ]);

    // ensureConnected 应立即跳过退避发起新连接
    for (let i = 0; i < 20 && globalThis.__testHarness.sockets.length === socketsBefore; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(globalThis.__testHarness.sockets.length, socketsBefore + 1);
    const ws2 = globalThis.__testHarness.sockets.at(-1);
    ws2.open();
    ws2.receive({ type: "welcome", device: { id: "dev-self-1111", nickname: "SelfPC" }, room: null });

    await sendPromise;

    assert.equal(store.tasks.length, 1);
    assert.equal(store.tasks[0].status, "waiting");
    const reqMsg = ws2.sent.find((m) => m.type === "transfer:request");
    assert.ok(reqMsg);
    assert.equal(reqMsg.filesMeta.length, 2);
    assert.equal(
      globalThis.__testHarness.messages.some((m) => m[0] === "warning" && String(m[1]).includes("信令未连接")),
      false
    );
  });

  it("传输通道优先级：用户本地记忆 > 服务端默认配置 > auto，服务端关闭中继时强制回退 auto", async () => {
    // 1. 首次访问无本地记忆 -> 采用服务端默认 relay
    globalThis.__testHarness.getClientConfig = async () => ({
      discovery_scope: "global",
      ice_servers: [],
      relay_enabled: true,
      default_channel: "relay",
    });
    const store1 = useTransferStore();
    await store1.init();
    assert.equal(store1.preferredChannel, "relay");

    // 2. 用户手动切回 auto -> 持久化到 localStorage，下次初始化即使服务端默认 relay 也优先保持 auto
    store1.setPreferredChannel("auto");
    assert.equal(store1.preferredChannel, "auto");
    assert.equal(globalThis.localStorage.getItem("lan_transfer_preferred_channel"), "auto");
    store1.cleanup();

    setActivePinia(createPinia());
    const store2 = useTransferStore();
    await store2.init();
    assert.equal(store2.preferredChannel, "auto");
    store2.cleanup();

    // 3. 服务端关闭中继时 -> 忽略本地 relay 记忆，强制 auto
    globalThis.localStorage.setItem("lan_transfer_preferred_channel", "relay");
    globalThis.__testHarness.getClientConfig = async () => ({
      discovery_scope: "global",
      ice_servers: [],
      relay_enabled: false,
      default_channel: "relay",
    });
    setActivePinia(createPinia());
    const store3 = useTransferStore();
    await store3.init();
    assert.equal(store3.preferredChannel, "auto");
  });
});
