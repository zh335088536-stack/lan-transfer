import { defineStore } from "pinia";
import { ElMessage } from "element-plus";
import { getClientConfig, registerDevice, updateDeviceNickname } from "@/request/api/device";
import { closeRoom, createRoom, joinRoom, leaveRoom } from "@/request/api/room";
import { getSessionResult, saveTransferRecord } from "@/request/api/record";
import { SignalingClient } from "@/utils/transfer/signaling";
import { PeerTransferSession, normalizeServerResult } from "@/utils/transfer/peer_session";
import { generateMediaPreviews } from "@/utils/transfer/media_preview";
import { cleanupStaleOpfsTempFiles, pickSaveTarget, resolveReceiveStoragePlan } from "@/utils/transfer/file_writer";
import {
  MAX_TRANSFER_FILE_COUNT,
  TRANSPORT_MODE,
  detectTransferType,
  generateUuid,
  sanitizeFileName,
} from "@/utils/transfer/protocol";

const NICKNAME_KEY = "lan_transfer_nickname";
const CHANNEL_PREFERENCE_KEY = "lan_transfer_preferred_channel";
const PENDING_REPORTS_STORAGE_KEY = "lan_pending_receipts";
const PENDING_SENDER_ACKS_STORAGE_KEY = "lan_pending_sender_acks";
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "rejected"]);

// 非响应式保存连接与 WebRTC 实例，避免 Vue Proxy 破坏原生对象
let signalingClient = null;
let wakeLockSentinel = null;
const activeSessions = new Map();
const pendingOutgoingFiles = new Map();
const acceptedReceiverIntents = new Map(); // sessionId -> { sessionId, to, peerWasOffline }
const pendingTerminalReports = new Map(); // sessionId -> { type: 'transfer:complete'|'transfer:fail'|'transfer:cancel', sessionId, to, ... }
const locallyCancelledSessions = new Set();

function readSessionStorageList(storageKey) {
  if (typeof sessionStorage === "undefined") return [];
  try {
    const raw = sessionStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeSessionStorageList(storageKey, list) {
  if (typeof sessionStorage === "undefined") return;
  try {
    if (list.length === 0) {
      sessionStorage.removeItem(storageKey);
    } else {
      sessionStorage.setItem(storageKey, JSON.stringify(list));
    }
  } catch {
    // 忽略隐私模式配额限制
  }
}

function persistPendingReportsToStorage() {
  writeSessionStorageList(PENDING_REPORTS_STORAGE_KEY, Array.from(pendingTerminalReports.values()));
}

function normalizePendingReport(raw) {
  if (!raw || !raw.sessionId) return null;
  // 兼容旧版仅存成功回执的结构（缺 type 时默认按完成消息恢复）
  const type = raw.type || "transfer:complete";
  if (type === "transfer:complete") {
    return {
      type,
      sessionId: raw.sessionId,
      to: raw.to || "",
      transportMode: raw.transportMode || TRANSPORT_MODE.P2P_WEBRTC,
      deliveryMode: raw.deliveryMode || "saved",
      avgSpeedBps: Number(raw.avgSpeedBps) || 0,
      fileCount: Number(raw.fileCount) || 0,
    };
  }
  if (type === "transfer:fail") {
    return {
      type,
      sessionId: raw.sessionId,
      to: raw.to || "",
      transportMode: raw.transportMode || TRANSPORT_MODE.P2P_WEBRTC,
      message: raw.message || "传输失败",
    };
  }
  if (type === "transfer:cancel") {
    return {
      type,
      sessionId: raw.sessionId,
      to: raw.to || "",
      reason: raw.reason || "用户取消",
    };
  }
  return null;
}

function buildOutboundReportPayload(report) {
  if (report.type === "transfer:complete") {
    return {
      type: "transfer:complete",
      to: report.to,
      sessionId: report.sessionId,
      transportMode: report.transportMode,
      deliveryMode: report.deliveryMode,
      avgSpeedBps: report.avgSpeedBps,
    };
  }
  if (report.type === "transfer:fail") {
    return {
      type: "transfer:fail",
      to: report.to,
      sessionId: report.sessionId,
      transportMode: report.transportMode,
      message: report.message,
    };
  }
  return {
    type: "transfer:cancel",
    to: report.to,
    sessionId: report.sessionId,
    reason: report.reason || "用户取消",
  };
}

function enqueuePendingReport(rawReport) {
  const report = normalizePendingReport(rawReport);
  if (!report) return null;
  pendingTerminalReports.set(report.sessionId, report);
  if (report.type === "transfer:cancel") {
    locallyCancelledSessions.add(report.sessionId);
  }
  persistPendingReportsToStorage();
  return report;
}

function clearPendingReport(sessionId) {
  if (pendingTerminalReports.delete(sessionId)) {
    persistPendingReportsToStorage();
  }
}

function loadPendingReportsFromStorage() {
  pendingTerminalReports.clear();
  locallyCancelledSessions.clear();
  for (const item of readSessionStorageList(PENDING_REPORTS_STORAGE_KEY)) {
    const normalized = normalizePendingReport(item);
    if (normalized) {
      pendingTerminalReports.set(normalized.sessionId, normalized);
      if (normalized.type === "transfer:cancel") {
        locallyCancelledSessions.add(normalized.sessionId);
      }
    }
  }
}

function isNotFoundHttpError(err) {
  return Boolean(err && err.response && err.response.status === 404);
}

async function acquireWakeLock() {
  if (wakeLockSentinel || typeof navigator === "undefined" || !navigator.wakeLock) return;
  try {
    wakeLockSentinel = await navigator.wakeLock.request("screen");
    wakeLockSentinel.addEventListener("release", () => {
      wakeLockSentinel = null;
    });
  } catch {
    // 浏览器不支持或页面不在前台时忽略
  }
}

async function releaseWakeLock() {
  if (!wakeLockSentinel) return;
  const sentinel = wakeLockSentinel;
  wakeLockSentinel = null;
  await sentinel.release().catch(() => {});
}

function disposeReceivedFileEntry(rf) {
  if (!rf) return;
  if (rf.previewUrl) {
    URL.revokeObjectURL(rf.previewUrl);
    rf.previewUrl = "";
  }
  if (typeof rf.dispose === "function") {
    rf.dispose();
    rf.dispose = null;
  }
  rf.blob = null;
}

export const useTransferStore = defineStore("transfer", {
  state: () => ({
    initialized: false,
    wsStatus: "disconnected", // 'connecting' | 'connected' | 'disconnected' | 'replaced'
    selfDevice: {
      id: "",
      nickname: "",
      ip: "",
      subnet_key: "",
      os_name: "",
      browser_name: "",
      device_type: 10,
    },
    clientConfig: {
      discovery_scope: "global",
      ice_servers: [],
      relay_enabled: true,
      default_channel: "auto",
    },
    currentRoom: null, // { id, code, room_name, creator_device_id, expire_time, has_pin }
    pendingRoomPromptCode: "",
    peers: [],
    peersSyncedSinceWelcome: false,
    selectedPeerId: "",
    preferredChannel: "auto", // 'auto' (P2P优先) | 'relay' (服务器HTTPS TCP零落盘直连)
    incomingRequest: null, // { sessionId, from, fromDevice, filesMeta, previews, transferType, totalBytes }
    incomingVerifyStatus: "ready", // 'ready' | 'checking' | 'offline'
    tasks: [], // 传输任务卡片列表
    receivedTexts: [], // 收到的快捷文本消息
  }),

  getters: {
    selectedPeer(state) {
      return state.peers.find((peer) => peer.id === state.selectedPeerId) || null;
    },
  },

  actions: {
    async init(initialRoomCode = "") {
      if (this.initialized) return;
      this.initialized = true;

      cleanupStaleOpfsTempFiles().catch(() => {});
      loadPendingReportsFromStorage();

      // 恢复同标签页刷新前尚未确认结果的任务摘要，便于刷新后查询权威结果或补报
      for (const savedTask of readSessionStorageList(PENDING_SENDER_ACKS_STORAGE_KEY)) {
        if (savedTask && savedTask.sessionId && !this.tasks.some((t) => t.sessionId === savedTask.sessionId)) {
          this.tasks.push({
            ...savedTask,
            status: savedTask.status || "awaiting_ack",
            serverConfirmed: false,
            restoredAfterReload: true,
          });
        }
      }

      const savedNickname = localStorage.getItem(NICKNAME_KEY) || "";
      this.selfDevice.nickname = savedNickname;

      try {
        const [registered, config] = await Promise.all([
          registerDevice({ nickname: savedNickname || undefined }),
          getClientConfig(),
        ]);
        this.selfDevice = {
          ...this.selfDevice,
          ...registered,
          ip: registered.last_ip || this.selfDevice.ip,
        };
        this.clientConfig = config;
        localStorage.setItem(NICKNAME_KEY, this.selfDevice.nickname);
        // 传输通道优先级：用户本地记忆 > 服务端默认配置 > auto（若服务端未开中继则强制 auto）
        const savedChannel = localStorage.getItem(CHANNEL_PREFERENCE_KEY);
        const serverDefault = config && config.default_channel === "relay" ? "relay" : "auto";
        if (!config || !config.relay_enabled) {
          this.preferredChannel = "auto";
        } else if (savedChannel === "auto" || savedChannel === "relay") {
          this.preferredChannel = savedChannel;
        } else {
          this.preferredChannel = serverDefault;
        }
      } catch {
        ElMessage.error("设备身份初始化失败，请刷新页面重试");
        this.initialized = false;
        return;
      }

      signalingClient = new SignalingClient({
        onStatusChange: (status) => {
          this.wsStatus = status;
          if (status !== "connected") {
            this.peersSyncedSinceWelcome = false;
            if (this.incomingRequest) {
              this.incomingVerifyStatus = "offline";
            }
          }
        },
        getActiveSessionIds: () => this.getActiveSessionIds(),
        onMessage: (msg) => this.handleSignalMessage(msg),
      });
      signalingClient.connect();

      if (initialRoomCode) {
        try {
          await this.joinExistingRoom({ code: initialRoomCode });
        } catch {
          this.pendingRoomPromptCode = initialRoomCode.trim().toUpperCase();
        }
      }
    },

    async changeNickname(nextName) {
      const cleaned = nextName.trim().slice(0, 64);
      if (!cleaned) return;
      const updated = await updateDeviceNickname({ nickname: cleaned });
      this.selfDevice.nickname = updated.nickname;
      localStorage.setItem(NICKNAME_KEY, updated.nickname);
      if (signalingClient) {
        signalingClient.updateNickname(updated.nickname);
      }
      ElMessage.success("设备昵称已更新");
    },

    async createNewRoom({ roomName, pin }) {
      const room = await createRoom({
        room_name: roomName || undefined,
        pin: pin || undefined,
      });
      if (signalingClient && this.wsStatus === "connected") {
        signalingClient.joinRoom(room.code);
      } else {
        this.currentRoom = room;
      }
      return room;
    },

    async joinExistingRoom({ code, pin }) {
      const normalized = code.trim().toUpperCase();
      const room = await joinRoom({ code: normalized, pin: pin || undefined });
      if (signalingClient && this.wsStatus === "connected") {
        signalingClient.joinRoom(room.code);
      } else {
        this.currentRoom = room;
      }
      return room;
    },

    async leaveCurrentRoom(closeOnServer = false) {
      if (!this.currentRoom) return;
      const code = this.currentRoom.code;
      if (closeOnServer && this.currentRoom.creator_device_id === this.selfDevice.id) {
        await closeRoom({ code });
      } else {
        await leaveRoom().catch(() => {});
        if (signalingClient) {
          signalingClient.leaveRoom();
        }
      }
      this.currentRoom = null;
      ElMessage.info(closeOnServer ? `房间 ${code} 已关闭，已返回局域网大厅` : "已返回局域网大厅");
    },

    selectPeer(peerId) {
      this.selectedPeerId = peerId;
    },

    setPreferredChannel(channel) {
      const normalized = channel === "relay" && this.clientConfig.relay_enabled ? "relay" : "auto";
      this.preferredChannel = normalized;
      localStorage.setItem(CHANNEL_PREFERENCE_KEY, normalized);
    },

    async sendTextToPeer(peer, content) {
      if (!peer || !content.trim()) return;
      if (!signalingClient) {
        ElMessage.warning("信令未初始化，请刷新页面重试");
        return;
      }
      const connected = await signalingClient.ensureConnected(5000);
      if (!connected) {
        ElMessage.warning("信令未连接，请稍后重试");
        return;
      }
      const id = generateUuid();
      const text = content.trim();
      const sent = signalingClient.send({
        type: "text:send",
        to: peer.id,
        sessionId: id,
        text,
        sentAt: Date.now(),
      });
      if (!sent) {
        ElMessage.error("发送失败：信令连接已断开");
        return;
      }
      ElMessage.success(`已发送文本给 ${peer.nickname}`);
    },

    async sendFilesToPeer(peer, entries) {
      if (!peer) {
        ElMessage.warning("请先选择一台在线设备");
        return;
      }
      if (!entries || entries.length === 0) return;
      if (entries.length > MAX_TRANSFER_FILE_COUNT) {
        ElMessage.error(
          `单次最多传输 ${MAX_TRANSFER_FILE_COUNT} 个文件，当前选择了 ${entries.length} 个文件，请分批或压缩后发送`
        );
        return;
      }
      if (!signalingClient) {
        ElMessage.warning("信令未初始化，请刷新页面重试");
        return;
      }

      // 手机从系统相册多选图片返回时 WS 可能刚从后台挂起断开，且 Safari 可能正在转码 HEIC，先给出即时提示再并行重连与抽缩略图
      const preparingTip =
        this.wsStatus !== "connected" || entries.length > 1
          ? ElMessage.info({
              message: `正在准备发送 ${entries.length} 个文件...`,
              duration: 0,
            })
          : null;

      let connected = false;
      let previews = [];
      try {
        [connected, previews] = await Promise.all([
          signalingClient.ensureConnected(8000),
          generateMediaPreviews(entries).catch(() => []),
        ]);
      } finally {
        if (preparingTip && typeof preparingTip.close === "function") {
          preparingTip.close();
        }
      }
      if (!connected) {
        ElMessage.warning("信令连接中断，重连超时，请检查网络后重试");
        return;
      }

      const sessionId = generateUuid();
      const filesMeta = entries.map((item) => ({
        name: sanitizeFileName(item.file.name),
        relative_path: item.relativePath || null,
        size: item.file.size,
        mime: item.file.type || "application/octet-stream",
      }));
      const totalBytes = filesMeta.reduce((acc, item) => acc + item.size, 0);
      const transferType = detectTransferType(entries);

      pendingOutgoingFiles.set(sessionId, { peer, entries, filesMeta, transferType, totalBytes });

      this.upsertTask({
        sessionId,
        direction: "send",
        peerNickname: peer.nickname,
        peerIp: peer.ip,
        filesMeta,
        totalBytes,
        transferredBytes: 0,
        progress: 0,
        speedBps: 0,
        transportMode: this.preferredChannel === "relay" ? TRANSPORT_MODE.RELAY_STREAM : TRANSPORT_MODE.P2P_WEBRTC,
        status: "waiting",
        serverConfirmed: false,
        deliveryMode: null,
        localFileState: null,
        currentFileIndex: 0,
        errorMessage: "",
        savedFiles: [],
        recordSaved: true,
        recordError: "",
      });

      const requestPayload = {
        type: "transfer:request",
        to: peer.id,
        sessionId,
        filesMeta,
        previews,
        transferType,
        totalBytes,
      };
      let sent = signalingClient.send(requestPayload);
      if (!sent && (await signalingClient.ensureConnected(5000))) {
        sent = signalingClient.send(requestPayload);
      }
      if (!sent) {
        pendingOutgoingFiles.delete(sessionId);
        this.markTaskFailed(sessionId, "信令连接已断开，请稍后重试");
        ElMessage.error("发送失败：信令连接已断开，请稍后重试");
      } else {
        this.persistPendingTasks();
      }
    },

    async verifyIncomingRequest() {
      const req = this.incomingRequest;
      if (!req) {
        this.incomingVerifyStatus = "ready";
        return;
      }
      const targetSessionId = req.sessionId;
      if (!signalingClient || this.wsStatus !== "connected") {
        this.incomingVerifyStatus = "offline";
        return;
      }
      this.incomingVerifyStatus = "checking";
      try {
        const res = await getSessionResult(targetSessionId, { silentError: true });
        if (!this.incomingRequest || this.incomingRequest.sessionId !== targetSessionId) {
          return;
        }
        if (res.status === "pending") {
          this.incomingVerifyStatus = "ready";
          return;
        }
        if (res.status === "accepted") {
          this.incomingRequest = null;
          this.incomingVerifyStatus = "ready";
          return;
        }
        if (TERMINAL_STATUSES.has(res.status)) {
          this.incomingRequest = null;
          this.incomingVerifyStatus = "ready";
          if (this.tasks.some((t) => t.sessionId === targetSessionId)) {
            this.applyAuthoritativeResult(normalizeServerResult(targetSessionId, res));
          } else {
            ElMessage.info(res.status === "cancelled" ? "对方已取消该传输邀请" : "该传输邀请已结束");
          }
          return;
        }
        this.incomingVerifyStatus = "offline";
      } catch (err) {
        if (!this.incomingRequest || this.incomingRequest.sessionId !== targetSessionId) {
          return;
        }
        if (isNotFoundHttpError(err)) {
          this.incomingRequest = null;
          this.incomingVerifyStatus = "ready";
          ElMessage.info("该传输邀请已过期");
          return;
        }
        this.incomingVerifyStatus = "offline";
      }
    },

    async acceptIncomingRequest(options = {}) {
      const choosePath = typeof options === "boolean" ? options : Boolean(options.choosePath);
      const conflictPolicy =
        typeof options === "object" && options.conflictPolicy ? options.conflictPolicy : "keep-both";

      const req = this.incomingRequest;
      if (!req) return;
      const targetSessionId = req.sessionId;

      if (!signalingClient || this.wsStatus !== "connected" || this.incomingVerifyStatus !== "ready") {
        throw new Error("信令连接尚未就绪或邀请未核对通过，请先点击重新核对");
      }

      let saveTarget = null;
      if (choosePath) {
        try {
          saveTarget = await pickSaveTarget();
        } catch (err) {
          if (err && err.message === "CANCELLED_BY_USER") {
            return;
          }
          throw err;
        }
        // 选择目录期间可能收到取消或另一份新邀请，旧回调只能处理原邀请
        if (!this.incomingRequest || this.incomingRequest.sessionId !== targetSessionId) {
          return;
        }
        if (!saveTarget) {
          throw new Error("未能获取本地保存目录权限，请重试或改用默认下载");
        }
      }

      const storagePlan = await resolveReceiveStoragePlan({
        filesMeta: req.filesMeta,
        saveTarget,
      });
      if (!this.incomingRequest || this.incomingRequest.sessionId !== targetSessionId) {
        return;
      }
      if (!storagePlan.allowed) {
        throw new Error(storagePlan.reason);
      }

      // 创建任务和发送 accept 前再次核对连接与服务端 pending 状态
      if (!signalingClient || this.wsStatus !== "connected" || this.incomingVerifyStatus !== "ready") {
        this.incomingVerifyStatus = "offline";
        throw new Error("信令已断开，已保留邀请，请等待重连并核对后再接收");
      }
      const latest = await this.checkServerResultForSession(targetSessionId);
      const isSameInvite = Boolean(this.incomingRequest && this.incomingRequest.sessionId === targetSessionId);

      // 已经获知的服务端终态/过期仍按原会话 ID 处理，避免影响已切换的新邀请
      if (latest && latest.expired) {
        if (isSameInvite) {
          this.incomingRequest = null;
          this.incomingVerifyStatus = "ready";
          ElMessage.info("该传输邀请已过期");
        }
        if (this.tasks.some((t) => t.sessionId === targetSessionId)) {
          this.markSessionExpired(targetSessionId);
        }
        return;
      }
      if (latest && TERMINAL_STATUSES.has(latest.status)) {
        const hasTask = this.tasks.some((t) => t.sessionId === targetSessionId);
        this.applyAuthoritativeResult(normalizeServerResult(targetSessionId, latest));
        if (isSameInvite && !hasTask) {
          ElMessage.info(latest.status === "cancelled" ? "对方已取消该传输邀请" : "该传输邀请已结束");
        }
        return;
      }

      if (!isSameInvite) {
        return;
      }
      if (!latest) {
        this.incomingVerifyStatus = "offline";
        throw new Error("无法核对邀请状态，请稍后点击重新核对");
      }
      if (latest.status !== "pending") {
        this.incomingRequest = null;
        this.incomingVerifyStatus = "ready";
        return;
      }
      // 最后一个 await 返回后再核对连接与该邀请核对状态：若期间断线，保留原邀请，绝不调用 session.fail()
      if (!signalingClient || this.wsStatus !== "connected" || this.incomingVerifyStatus !== "ready") {
        this.incomingVerifyStatus = "offline";
        throw new Error("信令连接已中断，已保留邀请，请等待重连并核对后再接收");
      }

      const session = new PeerTransferSession({
        sessionId: req.sessionId,
        role: "receiver",
        peerId: req.from,
        filesMeta: req.filesMeta,
        saveTarget,
        conflictPolicy,
        preferredTier: storagePlan.tier,
        iceServers: this.clientConfig.ice_servers,
        relayEnabled: this.clientConfig.relay_enabled,
        sendSignal: (payload) => (signalingClient ? signalingClient.send(payload) : false),
        checkServerResultFn: (sessionId) => this.checkServerResultForSession(sessionId),
        onServerResult: (normalized) => this.applyAuthoritativeResult(normalized),
        onLocalFilesCommitted: ({ sessionId, localFileState, savedFiles }) => {
          this.applyLocalFilesCommitted(sessionId, localFileState, savedFiles);
        },
        onUpdate: (info) => this.updateTaskProgress(info),
        onFileReady: (fileInfo) => this.attachReceivedFile(req.sessionId, fileInfo),
        onNotice: (msg) => ElMessage.warning(msg),
        onPendingReport: (report) => {
          enqueuePendingReport({
            ...report,
            fileCount: req.filesMeta.length,
          });
          this.persistPendingTasks();
        },
        onComplete: ({ deliveryMode, localFileState }) => {
          acceptedReceiverIntents.delete(req.sessionId);
          activeSessions.delete(req.sessionId);
          const task = this.tasks.find((item) => item.sessionId === req.sessionId);
          if (task && localFileState) {
            task.localFileState = localFileState;
          }
          if (!task || !task.serverConfirmed) {
            const doneText =
              deliveryMode === "saved"
                ? `本地已保存 ${req.filesMeta.length} 个文件，正在同步结果`
                : `已接收 ${req.filesMeta.length} 个文件并触发浏览器下载`;
            ElMessage.success(doneText);
          }
        },
        onError: (message) => {
          acceptedReceiverIntents.delete(req.sessionId);
          activeSessions.delete(req.sessionId);
          this.markTaskFailed(req.sessionId, message);
          ElMessage.error(`接收失败：${message}`);
        },
      });

      const sent = Boolean(
        signalingClient &&
        this.wsStatus === "connected" &&
        signalingClient.send({
          type: "transfer:accept",
          to: req.from,
          sessionId: req.sessionId,
        })
      );
      if (!sent) {
        session.destroy();
        this.incomingVerifyStatus = "offline";
        throw new Error("信令连接已断开，已保留邀请，请等待重连并核对后再接收");
      }

      this.incomingRequest = null;
      this.incomingVerifyStatus = "ready";

      this.upsertTask({
        sessionId: req.sessionId,
        direction: "receive",
        peerNickname: req.fromDevice.nickname,
        peerIp: req.fromDevice.ip,
        filesMeta: req.filesMeta,
        totalBytes: req.totalBytes,
        transferredBytes: 0,
        progress: 0,
        speedBps: 0,
        transportMode: TRANSPORT_MODE.P2P_WEBRTC,
        status: "connecting",
        serverConfirmed: false,
        deliveryMode: null,
        localFileState: null,
        currentFileIndex: 0,
        errorMessage: "",
        savedFiles: [],
        receivedFiles: [],
        recordSaved: true,
        recordError: "",
      });

      activeSessions.set(req.sessionId, session);
      acceptedReceiverIntents.set(req.sessionId, {
        sessionId: req.sessionId,
        to: req.from,
        peerWasOffline: false,
      });
      this.persistPendingTasks();
    },

    rejectIncomingRequest() {
      const req = this.incomingRequest;
      if (!req) return;
      this.incomingRequest = null;
      if (signalingClient) {
        signalingClient.send({
          type: "transfer:reject",
          to: req.from,
          sessionId: req.sessionId,
        });
      }
    },

    pauseTask(sessionId) {
      const session = activeSessions.get(sessionId);
      if (session) session.pause();
    },

    resumeTask(sessionId) {
      const session = activeSessions.get(sessionId);
      if (session) session.resume();
    },

    cancelTask(sessionId) {
      locallyCancelledSessions.add(sessionId);
      acceptedReceiverIntents.delete(sessionId);
      const session = activeSessions.get(sessionId);
      if (session) {
        session.cancel(true, "用户取消");
        activeSessions.delete(sessionId);
        this.persistPendingTasks();
        return;
      }
      const pending = pendingOutgoingFiles.get(sessionId);
      if (pending) {
        pendingOutgoingFiles.delete(sessionId);
        // 等待对方接受阶段取消也要先入待报队列再发送，防止断网丢报或迟到 accept 重启发送
        const report = enqueuePendingReport({
          type: "transfer:cancel",
          to: pending.peer.id,
          sessionId,
          reason: "用户取消",
        });
        if (signalingClient && report) {
          signalingClient.send(buildOutboundReportPayload(report));
        }
        this.updateTaskProgress({ sessionId, status: "cancelled" });
        this.persistPendingTasks();
      }
    },

    getActiveSessionIds() {
      const ids = [];
      for (const task of this.tasks) {
        if (["waiting", "connecting", "transferring", "paused", "reconnecting", "awaiting_ack"].includes(task.status)) {
          ids.push(task.sessionId);
        }
      }
      for (const sessionId of pendingTerminalReports.keys()) {
        if (!ids.includes(sessionId)) {
          ids.push(sessionId);
        }
      }
      return ids;
    },

    persistPendingTasks() {
      const list = this.tasks
        .filter(
          (task) =>
            !task.serverConfirmed &&
            [
              "waiting",
              "connecting",
              "awaiting_ack",
              "unconfirmed",
              "reconnecting",
              "completed",
              "failed",
              "cancelled",
            ].includes(task.status) &&
            (pendingTerminalReports.has(task.sessionId) ||
              ["waiting", "connecting", "awaiting_ack", "unconfirmed", "reconnecting"].includes(task.status))
        )
        .map((task) => ({
          sessionId: task.sessionId,
          direction: task.direction,
          peerNickname: task.peerNickname,
          peerIp: task.peerIp,
          filesMeta: task.filesMeta.slice(0, 5),
          totalBytes: task.totalBytes,
          transferredBytes: task.transferredBytes,
          progress: task.progress,
          speedBps: 0,
          transportMode: task.transportMode,
          status: task.status,
          deliveryMode: task.deliveryMode,
          localFileState: task.localFileState || null,
          currentFileIndex: task.currentFileIndex,
          errorMessage: task.errorMessage || "",
          savedFiles: [],
          recordSaved: task.recordSaved !== false,
          recordError: task.recordError || "",
        }));
      writeSessionStorageList(PENDING_SENDER_ACKS_STORAGE_KEY, list);
    },

    markSessionExpired(sessionId) {
      clearPendingReport(sessionId);
      pendingOutgoingFiles.delete(sessionId);
      acceptedReceiverIntents.delete(sessionId);
      const session = activeSessions.get(sessionId);
      if (session) {
        session.terminalConfirmed = true;
        session.finished = true;
        session.destroy();
        activeSessions.delete(sessionId);
      }
      const task = this.tasks.find((item) => item.sessionId === sessionId);
      if (task && !task.serverConfirmed) {
        task.status = "expired";
        task.errorMessage = "会话已过期，结果无法确认";
        task.serverConfirmed = true;
        this.syncWakeLock();
      }
      this.persistPendingTasks();
    },

    async flushPendingTerminalReports() {
      for (const report of Array.from(pendingTerminalReports.values())) {
        if (signalingClient && this.wsStatus === "connected") {
          signalingClient.send(buildOutboundReportPayload(report));
        }
        try {
          const res = await getSessionResult(report.sessionId, { silentError: true });
          if (TERMINAL_STATUSES.has(res.status)) {
            this.applyAuthoritativeResult({
              sessionId: report.sessionId,
              status: res.status,
              transportMode: res.transport_mode,
              deliveryMode: res.delivery_mode,
              avgSpeedBps: res.avg_speed_bps,
              errorMessage: res.error_message || "",
              recordSaved: res.record_saved,
              recordError: res.record_saved ? "" : "历史记录尚未写入，可点击重试保存",
            });
          }
        } catch (err) {
          if (isNotFoundHttpError(err)) {
            this.markSessionExpired(report.sessionId);
          }
          // 暂时断网或 5xx 保留待报项，等待下次重连继续补报
        }
      }
    },

    /**
     * 按 sessionId 同步领取待发送源文件并启动发送会话（供实时 transfer:accept、welcome 重连查询与 peers:update 共用）：
     * 在第一个异步步骤前同步删除 pendingOutgoingFiles 并登记 activeSessions，确保竞态下只创建一个发送会话。
     */
    startSenderSession(sessionId) {
      if (locallyCancelledSessions.has(sessionId)) {
        const pendingCancel = pendingTerminalReports.get(sessionId);
        if (pendingCancel && signalingClient && this.wsStatus === "connected") {
          signalingClient.send(buildOutboundReportPayload(pendingCancel));
        }
        return false;
      }
      if (activeSessions.has(sessionId)) {
        return false;
      }
      const task = this.tasks.find((item) => item.sessionId === sessionId);
      if (task && task.serverConfirmed) {
        pendingOutgoingFiles.delete(sessionId);
        return false;
      }
      const pending = pendingOutgoingFiles.get(sessionId);
      if (!pending) {
        return false;
      }
      pendingOutgoingFiles.delete(sessionId);

      this.updateTaskProgress({ sessionId, status: "connecting" });

      const session = new PeerTransferSession({
        sessionId,
        role: "sender",
        peerId: pending.peer.id,
        files: pending.entries,
        filesMeta: pending.filesMeta,
        iceServers: this.clientConfig.ice_servers,
        relayEnabled: this.clientConfig.relay_enabled,
        forceRelay: this.preferredChannel === "relay",
        sendSignal: (payload) => (signalingClient ? signalingClient.send(payload) : false),
        checkServerResultFn: (id) => this.checkServerResultForSession(id),
        onServerResult: (normalized) => this.applyAuthoritativeResult(normalized),
        onPendingReport: (report) => {
          enqueuePendingReport(report);
          this.persistPendingTasks();
        },
        onUpdate: (info) => this.updateTaskProgress(info),
        onAckTimeout: (id) => {
          this.queryTaskResult(id, { triggerProbe: true });
        },
        onComplete: ({ recordSaved, recordError }) => {
          activeSessions.delete(sessionId);
          const currentTask = this.tasks.find((item) => item.sessionId === sessionId);
          if (currentTask && recordSaved === false) {
            currentTask.recordSaved = false;
            currentTask.recordError = recordError || "历史记录写入失败";
          }
        },
        onError: (message, meta = {}) => {
          activeSessions.delete(sessionId);
          this.markTaskFailed(sessionId, message, meta);
          ElMessage.error(`发送失败：${message}`);
        },
      });
      activeSessions.set(sessionId, session);
      session.startAsSender().catch((err) => session.fail(err.message));
      return true;
    },

    /**
     * welcome 后核对本页仍在等待、仍持有源文件的发出邀请：
     * - pending：继续等待
     * - accepted：若接收方已在线立即启动，若接收方暂时离线则保留恢复依据等待其上线或再次通知
     * - 终态/过期：沿用统一终态与过期处理
     */
    async syncPendingOutgoingInvites() {
      const entries = Array.from(pendingOutgoingFiles.entries());
      for (const [sessionId] of entries) {
        if (
          locallyCancelledSessions.has(sessionId) ||
          pendingTerminalReports.has(sessionId) ||
          activeSessions.has(sessionId)
        ) {
          continue;
        }
        const latest = await this.checkServerResultForSession(sessionId);
        if (!latest) continue;
        if (latest.expired) {
          this.markSessionExpired(sessionId);
          continue;
        }
        if (TERMINAL_STATUSES.has(latest.status)) {
          this.applyAuthoritativeResult(normalizeServerResult(sessionId, latest));
          continue;
        }
        // 查询返回后再次核对本机取消、已确认终态与源文件是否仍待领取
        const task = this.tasks.find((item) => item.sessionId === sessionId);
        const pending = pendingOutgoingFiles.get(sessionId);
        if (
          !pending ||
          locallyCancelledSessions.has(sessionId) ||
          activeSessions.has(sessionId) ||
          (task && task.serverConfirmed)
        ) {
          continue;
        }
        if (latest.status === "accepted") {
          const peerOnline = this.peersSyncedSinceWelcome && this.peers.some((item) => item.id === pending.peer.id);
          if (peerOnline) {
            this.startSenderSession(sessionId);
          } else {
            pending.acceptedWaitingPeer = true;
            this.updateTaskProgress({ sessionId, status: "connecting" });
          }
        }
      }
    },

    /**
     * welcome 后核对本页已获用户确认但尚未收到发送方协商的接收意图：
     * - pending：重发同一次 accept
     * - accepted：复用现有接收器并幂等重发 accept 唤醒发送方
     * - 终态/过期：按统一结果收尾；查询失败保留意图供下次重连或手动重查重试
     */
    async syncAcceptedReceiverIntents() {
      for (const [sessionId, intent] of Array.from(acceptedReceiverIntents.entries())) {
        if (locallyCancelledSessions.has(sessionId) || pendingTerminalReports.has(sessionId)) {
          acceptedReceiverIntents.delete(sessionId);
          continue;
        }
        const session = activeSessions.get(sessionId);
        const task = this.tasks.find((item) => item.sessionId === sessionId);
        if (!session || (task && task.serverConfirmed) || session.hasReceivedPeerActivity()) {
          acceptedReceiverIntents.delete(sessionId);
          continue;
        }
        const latest = await this.checkServerResultForSession(sessionId);
        if (!latest) continue;
        if (latest.expired) {
          this.markSessionExpired(sessionId);
          continue;
        }
        if (TERMINAL_STATUSES.has(latest.status)) {
          this.applyAuthoritativeResult(normalizeServerResult(sessionId, latest));
          continue;
        }
        if (
          !acceptedReceiverIntents.has(sessionId) ||
          locallyCancelledSessions.has(sessionId) ||
          pendingTerminalReports.has(sessionId) ||
          activeSessions.get(sessionId) !== session ||
          session.hasReceivedPeerActivity()
        ) {
          continue;
        }
        if (latest.status === "pending" || latest.status === "accepted") {
          if (signalingClient && this.wsStatus === "connected") {
            signalingClient.send({
              type: "transfer:accept",
              to: intent.to,
              sessionId,
            });
          }
        }
      }
    },

    /**
     * peers:update 到达后恢复两类等待对端上线的会话：
     * 1. 发送方已查到 accepted 但接收方先前离线的任务
     * 2. 接收方已确认接收、尚未收到 offer/中继且发送方刚重新上线的任务
     */
    handlePeersOnlineRecovery() {
      const onlineIds = new Set(this.peers.map((item) => item.id));
      for (const [sessionId, pending] of Array.from(pendingOutgoingFiles.entries())) {
        if (pending.acceptedWaitingPeer && onlineIds.has(pending.peer.id)) {
          this.startSenderSession(sessionId);
        }
      }
      for (const [sessionId, intent] of Array.from(acceptedReceiverIntents.entries())) {
        const session = activeSessions.get(sessionId);
        if (!session || session.hasReceivedPeerActivity()) {
          acceptedReceiverIntents.delete(sessionId);
          continue;
        }
        if (onlineIds.has(intent.to)) {
          if (intent.peerWasOffline && signalingClient && this.wsStatus === "connected") {
            intent.peerWasOffline = false;
            signalingClient.send({
              type: "transfer:accept",
              to: intent.to,
              sessionId,
            });
          }
        } else {
          intent.peerWasOffline = true;
        }
      }
    },

    /**
     * 按活动会话的实际中断状态在 welcome 时恢复（不依赖任务卡片文案字符串）：
     * - 发送方有待报取消/失败时优先补报，不发断点探询
     * - 接收方旧数据通道已关且全部文件已提交落盘时，复用幂等完成回执流程
     * - 接收方仍持有未完成写入器时发一次 relay:request 唤醒发送方
     * - 发送方处于实际中断态且仍持有源文件时触发统一断点核对
     */
    recoverInterruptedSessionsOnWelcome() {
      if (!signalingClient || this.wsStatus !== "connected") return;
      for (const session of Array.from(activeSessions.values())) {
        if (pendingTerminalReports.has(session.sessionId)) {
          continue;
        }
        if (session.role === "receiver" && session.isReceiverFullyCommittedAwaitingReceipt()) {
          session.completeAsReceiver();
        } else if (session.role === "receiver" && session.isAwaitingResumeWakeup()) {
          signalingClient.send({
            type: "relay:request",
            to: session.peerId,
            sessionId: session.sessionId,
          });
        } else if (session.role === "sender" && session.isInterruptedNeedingReconnect()) {
          session.probeAfterReconnect();
        }
      }
    },

    applyLocalFilesCommitted(sessionId, localFileState, savedFiles) {
      const task = this.tasks.find((item) => item.sessionId === sessionId);
      if (!task) return;
      task.localFileState = localFileState;
      if (Array.isArray(savedFiles) && savedFiles.length > 0) {
        task.savedFiles = savedFiles;
      }
      this.persistPendingTasks();
    },

    async checkServerResultForSession(sessionId) {
      try {
        return await getSessionResult(sessionId, { silentError: true });
      } catch (err) {
        if (isNotFoundHttpError(err)) {
          return { expired: true };
        }
        return null;
      }
    },

    /**
     * 发送方/接收方主动查询服务端会话结果；若仍为 accepted 且本页保留源文件且无待报取消/失败，触发断点核对
     */
    async queryTaskResult(sessionId, { triggerProbe = true } = {}) {
      const task = this.tasks.find((item) => item.sessionId === sessionId);
      if (!task || task.serverConfirmed) return;
      try {
        const res = await getSessionResult(sessionId, { silentError: true });
        if (TERMINAL_STATUSES.has(res.status)) {
          this.applyAuthoritativeResult({
            sessionId,
            status: res.status,
            transportMode: res.transport_mode,
            deliveryMode: res.delivery_mode,
            avgSpeedBps: res.avg_speed_bps,
            errorMessage: res.error_message || "",
            recordSaved: res.record_saved,
            recordError: res.record_saved ? "" : "历史记录尚未写入，可点击重试保存",
          });
          return;
        }

        // 服务端仍为 pending / accepted
        const session = activeSessions.get(sessionId);
        const hasPendingCancelOrFail =
          pendingTerminalReports.has(sessionId) && pendingTerminalReports.get(sessionId).type !== "transfer:complete";

        if (res.status === "accepted" && !session && pendingOutgoingFiles.has(sessionId) && !hasPendingCancelOrFail) {
          const pending = pendingOutgoingFiles.get(sessionId);
          const peerOnline = this.peersSyncedSinceWelcome && this.peers.some((item) => item.id === pending.peer.id);
          if (peerOnline) {
            this.startSenderSession(sessionId);
          } else {
            pending.acceptedWaitingPeer = true;
            this.updateTaskProgress({ sessionId, status: "connecting" });
          }
          return;
        }

        const receiverIntent = acceptedReceiverIntents.get(sessionId);
        if (
          (res.status === "pending" || res.status === "accepted") &&
          receiverIntent &&
          session &&
          !session.hasReceivedPeerActivity() &&
          !hasPendingCancelOrFail &&
          signalingClient &&
          this.wsStatus === "connected"
        ) {
          signalingClient.send({
            type: "transfer:accept",
            to: receiverIntent.to,
            sessionId,
          });
          return;
        }

        if (triggerProbe && session && session.role === "sender" && !hasPendingCancelOrFail) {
          session.probeAfterReconnect();
          return;
        }

        if (!session && !pendingOutgoingFiles.has(sessionId) && task.restoredAfterReload) {
          task.status = "unconfirmed";
          task.errorMessage =
            task.direction === "send"
              ? "页面已刷新，源文件已丢失，请重新选择文件发送"
              : "页面已刷新，本地写入句柄已丢失，请重新接收";
          this.syncWakeLock();
          return;
        }

        if (task.status === "awaiting_ack") {
          task.status = "unconfirmed";
          this.syncWakeLock();
        }
      } catch (err) {
        if (isNotFoundHttpError(err)) {
          this.markSessionExpired(sessionId);
          return;
        }
        if (task.status === "awaiting_ack") {
          task.status = "unconfirmed";
          this.syncWakeLock();
        }
      }
    },

    async syncPendingTaskResults() {
      const candidates = this.tasks.filter(
        (task) =>
          !task.serverConfirmed &&
          (["awaiting_ack", "unconfirmed", "reconnecting"].includes(task.status) ||
            (task.restoredAfterReload && ["waiting", "connecting"].includes(task.status))) &&
          !pendingTerminalReports.has(task.sessionId)
      );
      for (const task of candidates) {
        await this.queryTaskResult(task.sessionId, { triggerProbe: true });
      }
    },

    async retrySaveTaskRecord(sessionId) {
      const task = this.tasks.find((item) => item.sessionId === sessionId);
      if (!task) return;
      try {
        await saveTransferRecord({ session_id: sessionId });
        task.recordSaved = true;
        task.recordError = "";
        ElMessage.success("历史记录已补录成功");
      } catch (err) {
        task.recordSaved = false;
        task.recordError = (err && err.message) || "历史记录写入失败";
      }
    },

    releaseTaskMemory(sessionId) {
      const task = this.tasks.find((item) => item.sessionId === sessionId);
      if (!task || !Array.isArray(task.receivedFiles)) return;
      for (const rf of task.receivedFiles) {
        disposeReceivedFileEntry(rf);
      }
      task.receivedFiles = [];
      ElMessage.success("已释放该任务的本地预览与缓存");
    },

    removeTask(sessionId) {
      const idx = this.tasks.findIndex((item) => item.sessionId === sessionId);
      if (idx < 0) return;
      const task = this.tasks[idx];
      if (Array.isArray(task.receivedFiles)) {
        for (const rf of task.receivedFiles) {
          disposeReceivedFileEntry(rf);
        }
      }
      this.tasks.splice(idx, 1);
      this.syncWakeLock();
      this.persistPendingTasks();
    },

    /**
     * 统一消费服务端权威终态（WS transfer:result 与 HTTP 查询共用此入口）：
     * - 首次服务端终态可覆盖本地先显的完成/取消/失败状态，同时保留接收端 localFileState 事实
     * - 确认后重复回执不再修改任务终态，不触发重新保存、删文件或再次上报
     */
    applyAuthoritativeResult(rawMsg) {
      const msg = normalizeServerResult(rawMsg && rawMsg.sessionId, rawMsg);
      if (!msg || !msg.sessionId) return;
      clearPendingReport(msg.sessionId);
      pendingOutgoingFiles.delete(msg.sessionId);
      acceptedReceiverIntents.delete(msg.sessionId);

      // 若旧收件邀请仍打开且命中已终态会话，按 ID 关闭邀请且不新建卡片
      if (this.incomingRequest && this.incomingRequest.sessionId === msg.sessionId) {
        this.incomingRequest = null;
        this.incomingVerifyStatus = "ready";
      }

      const session = activeSessions.get(msg.sessionId);
      const task = this.tasks.find((item) => item.sessionId === msg.sessionId);

      if (task && task.serverConfirmed) {
        if (msg.recordSaved === true) {
          task.recordSaved = true;
          task.recordError = "";
        } else if (msg.recordSaved === false && !task.recordSaved) {
          task.recordSaved = false;
          task.recordError = msg.recordError || "历史记录尚未写入，可点击重试保存";
        }
        return;
      }

      if (session) {
        activeSessions.delete(msg.sessionId);
        session.handleAuthoritativeResult(msg);
      }

      if (task) {
        const prevStatus = task.status;
        task.serverConfirmed = true;
        task.status = msg.status;
        if (msg.deliveryMode) task.deliveryMode = msg.deliveryMode;
        if (msg.transportMode) task.transportMode = msg.transportMode;
        if (typeof msg.avgSpeedBps === "number" && msg.avgSpeedBps > 0) {
          task.speedBps = msg.avgSpeedBps;
        }

        if (msg.status === "completed") {
          task.transferredBytes = task.totalBytes;
          task.progress = 100;
          task.errorMessage = "";
          if (task.direction === "send" && prevStatus !== "completed") {
            const label = msg.deliveryMode === "saved" ? "对方已保存文件" : "对方已接收文件（已发起下载）";
            ElMessage.success(label);
          }
        } else if (msg.status === "failed") {
          task.errorMessage = msg.errorMessage || task.errorMessage || "对方接收失败";
          if (prevStatus !== "failed") {
            ElMessage.error(`传输失败：${task.errorMessage}`);
          }
        } else if (msg.status === "cancelled" || msg.status === "rejected") {
          task.errorMessage = "";
          if (prevStatus === "completed" && msg.status === "cancelled") {
            ElMessage.info("服务端已确认该任务取消");
          }
        }

        if (msg.recordSaved === false) {
          task.recordSaved = false;
          task.recordError = msg.recordError || "历史记录尚未写入，可点击重试保存";
        } else if (msg.recordSaved === true) {
          task.recordSaved = true;
          task.recordError = "";
        }

        this.syncWakeLock();
      }

      this.persistPendingTasks();
    },

    handleSignalMessage(msg) {
      if (msg.type === "welcome") {
        if (msg.device) {
          this.selfDevice = { ...this.selfDevice, ...msg.device };
        }
        this.currentRoom = msg.room || null;
        this.peersSyncedSinceWelcome = false;
        // 收到 welcome 后：1.核对当前邀请 2.按原类型补报待报终态 3.核对待发送邀请与已确认接收意图 4.按实际中断态恢复收发会话 5.同步刷新遗留任务
        this.verifyIncomingRequest();
        this.flushPendingTerminalReports();
        this.syncPendingOutgoingInvites();
        this.syncAcceptedReceiverIntents();
        this.recoverInterruptedSessionsOnWelcome();
        this.syncPendingTaskResults();
        return;
      }

      if (msg.type === "room:joined" && msg.room) {
        this.currentRoom = msg.room;
        ElMessage.success(`已进入房间 ${msg.room.code}`);
        return;
      }

      if (msg.type === "room:left") {
        this.currentRoom = null;
        return;
      }

      if (msg.type === "room:closed") {
        const code = msg.room_code || (this.currentRoom && this.currentRoom.code) || "";
        this.currentRoom = null;
        const reasonText = msg.reason === "expired" ? "已过期" : "已被创建者关闭";
        ElMessage.warning(`房间 ${code} ${reasonText}，已返回局域网大厅`);
        return;
      }

      if (msg.type === "room:error") {
        this.currentRoom = null;
        ElMessage.warning(msg.message || "无法加入该房间");
        return;
      }

      if (msg.type === "error") {
        if (msg.message) {
          ElMessage.warning(msg.message);
        }
        return;
      }

      if (msg.type === "peers:update") {
        this.peers = msg.peers;
        this.peersSyncedSinceWelcome = true;
        if (this.selectedPeerId && !this.peers.some((item) => item.id === this.selectedPeerId)) {
          this.selectedPeerId = "";
        }
        this.handlePeersOnlineRecovery();
        return;
      }

      if (msg.type === "text:ack") {
        if (msg.recordSaved === false && msg.recordError) {
          ElMessage.warning(`文本已送达，但历史记录写入失败：${msg.recordError}`);
        }
        return;
      }

      if (msg.type === "text:send") {
        this.receivedTexts.unshift({
          id: msg.sessionId || generateUuid(),
          fromNickname: msg.fromDevice.nickname,
          fromIp: msg.fromDevice.ip,
          text: msg.text,
          receivedAt: msg.sentAt || Date.now(),
        });
        ElMessage.success(`收到来自 ${msg.fromDevice.nickname} 的文本消息`);
        return;
      }

      if (msg.type === "transfer:request") {
        this.incomingVerifyStatus = "ready";
        this.incomingRequest = {
          sessionId: msg.sessionId,
          from: msg.from,
          fromDevice: msg.fromDevice,
          filesMeta: msg.filesMeta,
          previews: msg.previews || [],
          transferType: msg.transferType,
          totalBytes: msg.totalBytes,
        };
        return;
      }

      if (msg.type === "transfer:accept") {
        this.startSenderSession(msg.sessionId);
        return;
      }

      if (msg.type === "transfer:result") {
        this.applyAuthoritativeResult(msg);
        return;
      }

      if (msg.type === "transfer:error") {
        if (msg.sessionId) {
          pendingOutgoingFiles.delete(msg.sessionId);
          acceptedReceiverIntents.delete(msg.sessionId);
          this.markTaskFailed(msg.sessionId, msg.message || "传输请求被服务端拒绝");
        }
        ElMessage.error(msg.message || "传输请求被服务端拒绝");
        return;
      }

      if (msg.type === "transfer:peer_offline") {
        pendingOutgoingFiles.delete(msg.sessionId);
        acceptedReceiverIntents.delete(msg.sessionId);
        this.markTaskFailed(msg.sessionId, msg.message || "对方设备已离线");
        ElMessage.warning(msg.message || "对方设备已离线，请让对方刷新页面后重试");
        return;
      }

      if (msg.type === "transfer:reject") {
        pendingOutgoingFiles.delete(msg.sessionId);
        acceptedReceiverIntents.delete(msg.sessionId);
        this.updateTaskProgress({ sessionId: msg.sessionId, status: "rejected" });
        ElMessage.warning("对方拒绝了此次传输");
        return;
      }

      if (msg.type === "transfer:cancel") {
        // 由对端或服务端通知触发的本地清理，绝不回送新的 cancel/fail
        pendingOutgoingFiles.delete(msg.sessionId);
        acceptedReceiverIntents.delete(msg.sessionId);
        if (this.incomingRequest && this.incomingRequest.sessionId === msg.sessionId) {
          this.incomingRequest = null;
          ElMessage.info("对方已取消发送");
        }
        const session = activeSessions.get(msg.sessionId);
        if (session) {
          session.cancel(false);
          activeSessions.delete(msg.sessionId);
        }
        return;
      }

      const session = activeSessions.get(msg.sessionId);
      if (!session) {
        if (msg.type === "transfer:resume_request") {
          const pendingReport = pendingTerminalReports.get(msg.sessionId);
          if (pendingReport && signalingClient) {
            signalingClient.send(buildOutboundReportPayload(pendingReport));
            if (pendingReport.type === "transfer:complete") {
              const allIndexes = Array.from({ length: pendingReport.fileCount || 0 }, (_, idx) => idx);
              signalingClient.send({
                type: "transfer:resume_ack",
                to: msg.from,
                sessionId: msg.sessionId,
                generation: Number(msg.generation) || 1,
                fileIndex: pendingReport.fileCount || 0,
                offset: 0,
                committedFiles: allIndexes,
                allCommitted: true,
                writerReset: false,
              });
            }
          }
        }
        return;
      }

      if (msg.type === "rtc:offer") {
        acceptedReceiverIntents.delete(msg.sessionId);
        session.handleOffer(msg.sdp);
      } else if (msg.type === "rtc:answer") {
        session.handleAnswer(msg.sdp).catch(() => {
          if (session.relayEnabled) {
            session.handleP2PDisconnect(session.channelGeneration, "WebRTC 应答处理失败");
          }
        });
      } else if (msg.type === "rtc:ice") {
        session.handleIceCandidate(msg.candidate);
      } else if (msg.type === "relay:request") {
        if (session.role === "sender") {
          // 接收端断线重连后发来唤醒通知：走统一核对流程（先查服务端再问断点，按需中继）
          session.probeAfterReconnect();
        }
      } else if (msg.type === "transfer:resume_request") {
        session.handleResumeRequest(msg);
      } else if (msg.type === "transfer:resume_ack") {
        session.handleResumeAck(msg);
      } else if (msg.type === "relay:ready") {
        acceptedReceiverIntents.delete(msg.sessionId);
        session.receiveFromRelay({
          generation: msg.generation,
          startFileIndex: msg.startFileIndex || 0,
          startOffset: msg.startOffset || 0,
          committedFiles: msg.committedFiles || [],
        });
      }
    },

    upsertTask(task) {
      const idx = this.tasks.findIndex((item) => item.sessionId === task.sessionId);
      if (idx >= 0) {
        this.tasks[idx] = { ...this.tasks[idx], ...task };
      } else {
        this.tasks.unshift(task);
      }
    },

    updateTaskProgress(info) {
      const task = this.tasks.find((item) => item.sessionId === info.sessionId);
      if (!task) return;
      // 服务端已确认终态后，不再被本地延迟进度回调覆写状态
      if (task.serverConfirmed) return;
      const next = { ...info };
      if (!next.localFileState && task.localFileState) {
        next.localFileState = task.localFileState;
      }
      Object.assign(task, next);
      this.syncWakeLock();
      if (
        ["awaiting_ack", "unconfirmed", "reconnecting", "completed", "failed", "cancelled", "expired"].includes(
          info.status
        )
      ) {
        this.persistPendingTasks();
      }
    },

    markTaskFailed(sessionId, message, meta = {}) {
      const task = this.tasks.find((item) => item.sessionId === sessionId);
      if (!task || task.serverConfirmed) return;
      task.status = "failed";
      task.errorMessage = message;
      if (meta.recordSaved === false) {
        task.recordSaved = false;
        task.recordError = meta.recordError || "历史记录写入失败";
      }
      this.syncWakeLock();
      this.persistPendingTasks();
    },

    syncWakeLock() {
      const hasActive = this.tasks.some((item) =>
        ["connecting", "transferring", "reconnecting", "awaiting_ack"].includes(item.status)
      );
      if (hasActive) {
        acquireWakeLock();
      } else {
        releaseWakeLock();
      }
    },

    attachReceivedFile(sessionId, fileInfo) {
      const task = this.tasks.find((item) => item.sessionId === sessionId);
      if (!task) {
        if (typeof fileInfo.dispose === "function") fileInfo.dispose();
        return;
      }
      if (!Array.isArray(task.receivedFiles)) {
        task.receivedFiles = [];
      }
      const isImage = typeof fileInfo.mime === "string" && fileInfo.mime.startsWith("image/");
      task.receivedFiles.push({
        name: fileInfo.name,
        savedRelativePath: fileInfo.savedRelativePath || fileInfo.name,
        renamed: Boolean(fileInfo.renamed),
        mime: fileInfo.mime,
        size: fileInfo.size,
        tier: fileInfo.tier,
        blob: fileInfo.blob,
        previewUrl: isImage && fileInfo.blob ? URL.createObjectURL(fileInfo.blob) : "",
        markDownloaded: fileInfo.markDownloaded || null,
        dispose: fileInfo.dispose || null,
      });
    },

    cleanup() {
      for (const task of this.tasks) {
        if (Array.isArray(task.receivedFiles)) {
          for (const rf of task.receivedFiles) {
            disposeReceivedFileEntry(rf);
          }
        }
      }
      releaseWakeLock();
      for (const session of activeSessions.values()) {
        session.destroy();
      }
      activeSessions.clear();
      pendingOutgoingFiles.clear();
      acceptedReceiverIntents.clear();
      this.peersSyncedSinceWelcome = false;
      if (signalingClient) {
        signalingClient.close();
        signalingClient = null;
      }
      this.initialized = false;
    },
  },
});
