import {
  BUFFER_HIGH_WATERMARK,
  BUFFER_LOW_THRESHOLD,
  READ_BLOCK_SIZE,
  TRANSPORT_MODE,
  computePayloadChunkSize,
  decodeChunkFrame,
  encodeChunkFrame,
} from "./protocol.js";
import { BLOB_SAFE_LIMIT_BYTES, createFileWriter, pageMemoryBudget } from "./file_writer.js";
import { getRelayDownloadUrl, uploadRelayFile } from "../../request/api/relay/index.js";

const P2P_FALLBACK_TIMEOUT_MS = 5000;
const RESUME_ACK_TIMEOUT_MS = 15000;
const RECEIVER_ACK_TIMEOUT_MS = 20000;
const PROGRESS_TICK_MS = 150;
const SPEED_WINDOW_MS = 1200;
const RX_PAUSE_WATERMARK = 16 * 1024 * 1024;
const RX_RESUME_WATERMARK = 4 * 1024 * 1024;

export function normalizeServerResult(sessionId, raw) {
  if (!raw) return null;
  const recordSaved = raw.recordSaved !== undefined ? raw.recordSaved : raw.record_saved;
  const rawRecordError = raw.recordError || raw.record_error || "";
  return {
    sessionId: raw.sessionId || raw.session_id || sessionId,
    status: raw.status,
    transportMode: raw.transportMode || raw.transport_mode || undefined,
    deliveryMode: raw.deliveryMode || raw.delivery_mode || undefined,
    avgSpeedBps:
      typeof raw.avgSpeedBps === "number"
        ? raw.avgSpeedBps
        : typeof raw.avg_speed_bps === "number"
          ? raw.avg_speed_bps
          : undefined,
    errorMessage: raw.errorMessage || raw.error_message || "",
    recordSaved: recordSaved !== undefined ? Boolean(recordSaved) : undefined,
    recordError: rawRecordError || (recordSaved === false ? "历史记录尚未写入，可点击重试保存" : ""),
  };
}

/**
 * 单次点对点传输会话（支持发送端与接收端）：
 * - P2P DataChannel 接入 14 字节二进制分片帧（fileIndex + chunkIndex + payloadLen + CRC32）
 * - 发送端 4MB 双缓冲预读 + 发送水位背压；接收端 4MB 合并落盘 + 积压反压流控
 * - 首次建连 5 秒超时自动切中继；P2P 传输中途断开时在双方页面仍打开的前提下协商断点并切中继续传
 * - 统一由接收端核对字节并关闭写入器后回执确认完成，发送端区分“等待对方确认”与“已完成”
 */
export class PeerTransferSession {
  constructor(options) {
    this.sessionId = options.sessionId;
    this.role = options.role; // 'sender' | 'receiver'
    this.peerId = options.peerId;
    this.files = options.files || []; // sender: [{ file, relativePath }]
    this.filesMeta = options.filesMeta || []; // [{ name, relative_path, size, mime }]
    this.saveTarget = options.saveTarget || null;
    this.conflictPolicy = options.conflictPolicy || "keep-both";
    this.preferredTier = options.preferredTier || null;
    this.memoryBudget = options.memoryBudget || pageMemoryBudget;
    this.opfsRootOverride = options.opfsRootOverride || null;
    this.iceServers = options.iceServers || [];
    this.relayEnabled = options.relayEnabled !== false;
    this.forceRelay = Boolean(options.forceRelay);
    this.sendSignal = options.sendSignal;
    this.onUpdate = options.onUpdate;
    this.onFileReady = options.onFileReady;
    this.onComplete = options.onComplete;
    this.onError = options.onError;
    this.onAckTimeout = options.onAckTimeout;
    this.onNotice = options.onNotice;
    this.onPendingReport = options.onPendingReport || options.onPendingReceipt || null;
    this.onServerResult = options.onServerResult || null;
    this.onLocalFilesCommitted = options.onLocalFilesCommitted || null;
    this.checkServerResultFn = options.checkServerResultFn || null;

    // 可注入依赖，便于单元测试直接驱动生产收发循环
    this.uploadRelayFileFn = options.uploadRelayFileFn || uploadRelayFile;
    this.createFileWriterFn = options.createFileWriterFn || createFileWriter;
    this.fetchFn = options.fetchFn || (typeof fetch === "function" ? (...args) => fetch(...args) : null);
    this.fallbackTimeoutMs = options.fallbackTimeoutMs || P2P_FALLBACK_TIMEOUT_MS;
    this.resumeAckTimeoutMs = options.resumeAckTimeoutMs || RESUME_ACK_TIMEOUT_MS;
    this.ackTimeoutMs = options.ackTimeoutMs || RECEIVER_ACK_TIMEOUT_MS;

    this.pc = null;
    this.ctrlChannel = null;
    this.dataChannel = null;
    this.pendingCandidates = [];
    this.fallbackTimer = null;
    this.resumeAckTimer = null;
    this.ackTimer = null;

    this.channelGeneration = 0;
    this.pendingResumeGeneration = 0;
    this.transportMode = TRANSPORT_MODE.P2P_WEBRTC;
    this.relayAbortController = null;
    this.p2pSendingStarted = false;
    this.hasSentAnyFrame = false;
    this.allDataSent = false;
    this.awaitingAck = false;
    this.reconciling = false;
    this.probeInFlight = false;
    this.pendingWakeupAfterProbe = false;
    this.activeProbeToken = 0;
    this.interruptedAwaitingResume = false;
    this.hasLocalTerminalReport = false;
    this.peerActivitySeen = false;
    this.receiverCloseHandling = false;
    this.localFileState = null;
    this.pendingReceipt = null;

    this.paused = false;
    this.rxPaused = false;
    this.cancelled = false;
    this.finished = false;
    this.terminalConfirmed = false;
    this.resumeWaiters = [];

    this.totalBytes = this.filesMeta.reduce((acc, item) => acc + Math.max(0, Number(item.size) || 0), 0);
    this.enqueuedBytes = 0;
    this.transferredBytes = 0;
    this.startedAt = Date.now();
    this.speedSamples = [];
    this.progressTimer = null;
    this.speedBps = 0;
    this.currentFileIndex = 0;

    // 接收端串行落盘队列、同批重名预约表、已提交文件与断点状态
    this.batchReserved = new Set();
    this.activeWriter = null;
    this.writerClosing = false;
    this.activeFileIndex = -1;
    this.expectedChunkIndex = 0;
    this.activeFileReceivedBytes = 0;
    this.writeChain = Promise.resolve();
    this.pendingWriteBytes = 0;
    this.sentRxPause = false;
    this.committedFileIndexes = new Set();
    this.completedFiles = 0;
    this.savedFiles = [];
    this.deliveryMode = null;
  }

  async startAsSender() {
    if (this.forceRelay && this.relayEnabled) {
      await this.switchToRelay({ startFileIndex: 0, startOffset: 0, committedFiles: [] });
      return;
    }
    const gen = ++this.channelGeneration;
    try {
      if (typeof RTCPeerConnection === "undefined") {
        throw new Error("当前浏览器不支持 WebRTC");
      }
      this.createPeerConnection(gen);
      this.ctrlChannel = this.pc.createDataChannel("ctrl", { ordered: true });
      this.dataChannel = this.pc.createDataChannel("data", { ordered: true });
      this.setupCtrlChannel(this.ctrlChannel, gen);
      this.setupDataChannel(this.dataChannel, gen);

      const offer = await this.pc.createOffer();
      if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
      await this.pc.setLocalDescription(offer);
      this.sendSignal({
        type: "rtc:offer",
        to: this.peerId,
        sessionId: this.sessionId,
        sdp: this.pc.localDescription,
      });

      this.armFallbackTimer(gen);
    } catch (err) {
      if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
      if (this.relayEnabled) {
        await this.switchToRelay({ startFileIndex: 0, startOffset: 0, committedFiles: [] });
      } else {
        this.fail(err.message || "P2P 初始化失败");
      }
    }
  }

  async handleOffer(sdp) {
    if (this.cancelled || this.finished) return;
    this.peerActivitySeen = true;
    const gen = ++this.channelGeneration;
    try {
      if (typeof RTCPeerConnection === "undefined") {
        throw new Error("当前浏览器不支持 WebRTC");
      }
      this.createPeerConnection(gen);
      this.pc.ondatachannel = (event) => {
        if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
        if (event.channel.label === "ctrl") {
          this.ctrlChannel = event.channel;
          this.setupCtrlChannel(this.ctrlChannel, gen);
        } else if (event.channel.label === "data") {
          this.dataChannel = event.channel;
          this.setupDataChannel(this.dataChannel, gen);
        }
      };

      await this.pc.setRemoteDescription(new RTCSessionDescription(sdp));
      if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
      await this.flushPendingCandidates(gen);
      const answer = await this.pc.createAnswer();
      if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
      await this.pc.setLocalDescription(answer);
      this.sendSignal({
        type: "rtc:answer",
        to: this.peerId,
        sessionId: this.sessionId,
        sdp: this.pc.localDescription,
      });
    } catch (err) {
      if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
      // 接收端若 WebRTC 受限（如微信内置浏览器），切勿销毁会话，立即通知发送端走流式中继
      if (this.relayEnabled) {
        this.closePeerConnection();
        this.sendSignal({
          type: "relay:request",
          to: this.peerId,
          sessionId: this.sessionId,
        });
      } else {
        this.fail(err.message || "P2P 应答失败");
      }
    }
  }

  async handleAnswer(sdp) {
    if (!this.pc || this.cancelled || this.finished) return;
    const gen = this.channelGeneration;
    await this.pc.setRemoteDescription(new RTCSessionDescription(sdp));
    await this.flushPendingCandidates(gen);
  }

  async handleIceCandidate(candidate) {
    if (!candidate || this.cancelled || this.finished) return;
    if (!this.pc || !this.pc.remoteDescription) {
      this.pendingCandidates.push(candidate);
      return;
    }
    await this.pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => {});
  }

  async flushPendingCandidates(gen) {
    const queue = this.pendingCandidates.splice(0);
    for (const candidate of queue) {
      if (!this.pc || gen !== this.channelGeneration) return;
      await this.pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => {});
    }
  }

  createPeerConnection(gen) {
    this.pc = new RTCPeerConnection({ iceServers: this.iceServers });
    this.pc.onicecandidate = (event) => {
      if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
      if (event.candidate) {
        this.sendSignal({
          type: "rtc:ice",
          to: this.peerId,
          sessionId: this.sessionId,
          candidate: event.candidate,
        });
      }
    };
    this.pc.onconnectionstatechange = () => {
      if (!this.pc || gen !== this.channelGeneration || this.finished || this.cancelled) return;
      if (this.pc.connectionState === "failed") {
        this.handleP2PDisconnect(gen, "P2P 连接断开");
      }
    };
  }

  hasReceivedPeerActivity() {
    return Boolean(this.peerActivitySeen);
  }

  isReceiverFullyCommittedAwaitingReceipt() {
    if (this.role !== "receiver") return false;
    if (this.finished || this.cancelled || this.terminalConfirmed || this.hasLocalTerminalReport) return false;
    if (this.filesMeta.length === 0 || this.committedFileIndexes.size !== this.filesMeta.length) return false;
    const dcOpen = this.dataChannel && this.dataChannel.readyState === "open";
    return !dcOpen;
  }

  isAwaitingResumeWakeup() {
    if (this.role !== "receiver") return false;
    if (this.finished || this.cancelled || this.terminalConfirmed || this.hasLocalTerminalReport) return false;
    if (this.committedFileIndexes.size >= this.filesMeta.length) return false;
    if (!this.interruptedAwaitingResume) return false;
    const dcOpen = this.dataChannel && this.dataChannel.readyState === "open";
    return this.transportMode === TRANSPORT_MODE.P2P_WEBRTC && !dcOpen;
  }

  isInterruptedNeedingReconnect() {
    if (this.role !== "sender") return false;
    if (this.finished || this.cancelled || this.terminalConfirmed || this.hasLocalTerminalReport) return false;
    if (!this.files || this.files.length === 0) return false;
    if (this.interruptedAwaitingResume || this.awaitingAck) return true;
    const dcOpen = this.dataChannel && this.dataChannel.readyState === "open";
    return this.transportMode === TRANSPORT_MODE.P2P_WEBRTC && this.p2pSendingStarted && !dcOpen;
  }

  dispatchServerTerminalResult(raw) {
    this.activeProbeToken += 1;
    this.pendingWakeupAfterProbe = false;
    this.probeInFlight = false;
    this.reconciling = false;
    this.interruptedAwaitingResume = false;
    const normalized = normalizeServerResult(this.sessionId, raw);
    if (!normalized) return;
    if (typeof this.onServerResult === "function") {
      this.onServerResult(normalized);
    } else {
      this.handleAuthoritativeResult(normalized);
    }
  }

  notifyAllLocalFilesCommittedIfReady() {
    if (this.committedFileIndexes.size !== this.filesMeta.length) return;
    if (this.localFileState) return;
    const localMode = this.resolveDeliveryMode();
    this.localFileState = localMode;
    if (typeof this.onLocalFilesCommitted === "function") {
      this.onLocalFilesCommitted({
        sessionId: this.sessionId,
        localFileState: localMode,
        savedFiles: this.savedFiles.slice(),
      });
    }
  }

  probeAfterReconnect() {
    if (
      this.role !== "sender" ||
      this.finished ||
      this.cancelled ||
      this.terminalConfirmed ||
      this.hasLocalTerminalReport
    ) {
      return;
    }
    if (!this.files || this.files.length === 0) return;
    if (this.transportMode !== TRANSPORT_MODE.P2P_WEBRTC && !this.allDataSent) return;
    if (this.probeInFlight) {
      // 当前已有在途探询时记录一次待处理唤醒（多次通知合并为一次），避免丢弃接收方刚上线发来的唤醒
      this.pendingWakeupAfterProbe = true;
      return;
    }
    this.reconcileAfterDisconnect(this.channelGeneration, "信令重连或对端唤醒核对断点");
  }

  handleP2PDisconnect(gen, reason) {
    if (gen !== this.channelGeneration || this.finished || this.cancelled || this.terminalConfirmed) return;
    if (this.transportMode !== TRANSPORT_MODE.P2P_WEBRTC) {
      return;
    }

    // 通道中断立即停止旧进度定时器，避免 150ms 定时器把“等待重连”刷回“传输中”
    this.stopProgressTicker();
    this.interruptedAwaitingResume = true;

    if (this.role === "sender") {
      if (!this.relayEnabled && !this.allDataSent) {
        this.fail(reason || "P2P 连接中断");
        return;
      }
      if (!this.hasSentAnyFrame && this.relayEnabled) {
        this.interruptedAwaitingResume = false;
        this.switchToRelay({ startFileIndex: 0, startOffset: 0, committedFiles: [] });
      } else {
        this.reconcileAfterDisconnect(gen, reason);
      }
    } else {
      this.handleReceiverP2PClose(gen, reason);
    }
  }

  /**
   * 接收端观察到 P2P 通道关闭/断开时的统一收尾：
   * - 覆盖所有文件已提交（唯独丢 session-end）以及末次写入/关闭尚在 writeChain 排队两种情况
   * - 排空 writeChain 后若全部文件均已校验关闭且无优先取消/失败，立即补发幂等完成回执；仍有缺口则唤醒发送方按偏移续传
   */
  async handleReceiverP2PClose(gen) {
    if (
      this.role !== "receiver" ||
      this.cancelled ||
      this.finished ||
      this.terminalConfirmed ||
      this.hasLocalTerminalReport ||
      this.receiverCloseHandling
    ) {
      return;
    }
    this.receiverCloseHandling = true;
    this.stopProgressTicker();
    this.interruptedAwaitingResume = true;
    this.closePeerConnection();

    try {
      await this.writeChain.catch(() => {});
      if (
        gen !== this.channelGeneration ||
        this.cancelled ||
        this.finished ||
        this.terminalConfirmed ||
        this.hasLocalTerminalReport
      ) {
        return;
      }

      if (this.committedFileIndexes.size === this.filesMeta.length) {
        this.interruptedAwaitingResume = false;
        this.completeAsReceiver();
        return;
      }

      this.emitProgress("reconnecting");
      this.sendSignal({
        type: "relay:request",
        to: this.peerId,
        sessionId: this.sessionId,
      });
    } finally {
      this.receiverCloseHandling = false;
    }
  }

  /**
   * 传输中或尾段断线/重连后的统一核对流程（单会话仅允许一个有效探询，并保留探询期间到来的唤醒）：
   * 1. 先查询服务端是否已有权威终态结果（有则经 Store 统一消费，零中继上传）
   * 2. 仍为 accepted 且无本地取消/失败待报时，向接收端询问已提交清单与当前写入偏移
   * 3. 仅当接收端确认存在实际缺口时才切中继补发剩余字节
   */
  async reconcileAfterDisconnect(gen, reason) {
    if (
      this.role !== "sender" ||
      this.finished ||
      this.cancelled ||
      this.terminalConfirmed ||
      this.hasLocalTerminalReport
    ) {
      return;
    }
    if (this.probeInFlight) {
      this.pendingWakeupAfterProbe = true;
      return;
    }
    this.stopProgressTicker();
    this.interruptedAwaitingResume = true;
    this.probeInFlight = true;
    this.reconciling = true;
    this.clearFallbackTimer();
    const token = ++this.activeProbeToken;

    try {
      if (typeof this.checkServerResultFn === "function") {
        const serverRes = await this.checkServerResultFn(this.sessionId).catch(() => null);
        if (
          token !== this.activeProbeToken ||
          this.finished ||
          this.cancelled ||
          this.terminalConfirmed ||
          this.hasLocalTerminalReport
        ) {
          return;
        }
        if (serverRes && serverRes.expired) {
          this.activeProbeToken += 1;
          this.pendingWakeupAfterProbe = false;
          this.probeInFlight = false;
          this.reconciling = false;
          this.interruptedAwaitingResume = false;
          this.terminalConfirmed = true;
          this.finished = true;
          this.destroy();
          this.emitProgress("expired");
          return;
        }
        if (serverRes && ["completed", "failed", "cancelled", "rejected"].includes(serverRes.status)) {
          this.dispatchServerTerminalResult(serverRes);
          return;
        }
      }

      if (
        token !== this.activeProbeToken ||
        this.finished ||
        this.cancelled ||
        this.terminalConfirmed ||
        this.hasLocalTerminalReport ||
        gen !== this.channelGeneration
      ) {
        if (token === this.activeProbeToken) {
          this.probeInFlight = false;
          this.reconciling = false;
        }
        return;
      }

      this.initiateResumeToRelay({
        keepAwaitingStatus: this.allDataSent,
        probeToken: token,
        reason,
      });
    } catch {
      if (token === this.activeProbeToken) {
        this.probeInFlight = false;
        this.reconciling = false;
      }
    }
  }

  armFallbackTimer(gen) {
    if (!this.relayEnabled) return;
    this.clearFallbackTimer();
    this.fallbackTimer = setTimeout(() => {
      if (gen !== this.channelGeneration || this.finished || this.cancelled) return;
      const dataOpen = this.dataChannel && this.dataChannel.readyState === "open";
      if (!dataOpen && this.transportMode === TRANSPORT_MODE.P2P_WEBRTC) {
        this.switchToRelay({ startFileIndex: 0, startOffset: 0, committedFiles: [] });
      }
    }, this.fallbackTimeoutMs);
  }

  clearFallbackTimer() {
    if (this.fallbackTimer) {
      clearTimeout(this.fallbackTimer);
      this.fallbackTimer = null;
    }
  }

  clearResumeAckTimer() {
    if (this.resumeAckTimer) {
      clearTimeout(this.resumeAckTimer);
      this.resumeAckTimer = null;
    }
  }

  clearAckTimer() {
    if (this.ackTimer) {
      clearTimeout(this.ackTimer);
      this.ackTimer = null;
    }
  }

  setupCtrlChannel(channel, gen) {
    channel.onopen = () => {
      if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
      this.tryBeginP2PSending(gen);
    };
    channel.onmessage = (event) => {
      if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      this.handleCtrlMessage(msg, gen);
    };
  }

  setupDataChannel(channel, gen) {
    channel.binaryType = "arraybuffer";
    channel.bufferedAmountLowThreshold = BUFFER_LOW_THRESHOLD;
    channel.onopen = () => {
      if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
      this.clearFallbackTimer();
      this.tryBeginP2PSending(gen);
    };
    channel.onclose = () => {
      if (gen !== this.channelGeneration || this.cancelled || this.finished || this.terminalConfirmed) return;
      if (this.role === "sender" && this.p2pSendingStarted) {
        this.handleP2PDisconnect(gen, "P2P 数据通道关闭");
      } else if (this.role === "receiver") {
        this.handleP2PDisconnect(gen, "P2P 数据通道关闭");
      }
    };
    channel.onmessage = (event) => {
      if (gen !== this.channelGeneration || this.role !== "receiver" || this.cancelled || this.finished) return;
      if (typeof event.data === "string") {
        let marker;
        try {
          marker = JSON.parse(event.data);
        } catch {
          return;
        }
        this.enqueueDataMarker(marker, gen);
      } else {
        this.enqueueRawBinary(event.data, gen);
      }
    };
  }

  tryBeginP2PSending(gen) {
    if (gen !== this.channelGeneration || this.role !== "sender" || this.p2pSendingStarted) return;
    if (
      this.ctrlChannel &&
      this.ctrlChannel.readyState === "open" &&
      this.dataChannel &&
      this.dataChannel.readyState === "open"
    ) {
      this.p2pSendingStarted = true;
      this.startedAt = Date.now();
      this.speedSamples = [{ ts: this.startedAt, bytes: 0 }];
      this.startProgressTicker();
      this.emitProgress("transferring");
      this.runP2PSendLoop(gen).catch((err) => {
        if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
        if (this.relayEnabled && !this.allDataSent) {
          this.handleP2PDisconnect(gen, err.message || "P2P 发送中断");
        } else {
          this.fail(err.message || "P2P 发送失败");
        }
      });
    }
  }

  negotiatePayloadChunkSize() {
    const maxMsg = this.pc && this.pc.sctp && this.pc.sctp.maxMessageSize ? this.pc.sctp.maxMessageSize : 0;
    return computePayloadChunkSize(maxMsg);
  }

  sendCtrl(msg) {
    if (this.ctrlChannel && this.ctrlChannel.readyState === "open") {
      this.ctrlChannel.send(JSON.stringify(msg));
    }
  }

  async waitForBackpressure(gen) {
    if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
    if (!this.dataChannel || this.dataChannel.bufferedAmount < BUFFER_HIGH_WATERMARK) {
      return;
    }
    const dc = this.dataChannel;
    await new Promise((resolve, reject) => {
      const onLow = () => {
        cleanup();
        resolve();
      };
      const onClose = () => {
        cleanup();
        reject(new Error("数据通道已关闭"));
      };
      const cleanup = () => {
        dc.removeEventListener("bufferedamountlow", onLow);
        dc.removeEventListener("close", onClose);
      };
      dc.addEventListener("bufferedamountlow", onLow);
      dc.addEventListener("close", onClose);
    });
  }

  async waitIfPaused(gen) {
    while ((this.paused || this.rxPaused) && !this.cancelled && !this.finished && gen === this.channelGeneration) {
      await new Promise((resolve) => this.resumeWaiters.push(resolve));
    }
    if (this.cancelled) {
      throw new Error("传输已取消");
    }
  }

  /**
   * 生产 P2P 发送循环：
   * - 4MB 磁盘双缓冲预读 + 14 字节二进制分片帧（fileIndex/chunkIndex/payloadLen/CRC32）+ 发送水位背压
   * - 每个循环步骤检查 channelGeneration，保证切换通道时旧循环立即静默退出
   */
  async runP2PSendLoop(gen) {
    const payloadChunkSize = this.negotiatePayloadChunkSize();

    for (let fileIndex = 0; fileIndex < this.files.length; fileIndex += 1) {
      if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
      await this.waitIfPaused(gen);
      await this.waitForBackpressure(gen);
      if (gen !== this.channelGeneration || this.cancelled || this.finished) return;

      this.currentFileIndex = fileIndex;
      const { file } = this.files[fileIndex];

      if (!this.dataChannel || this.dataChannel.readyState !== "open") {
        throw new Error("P2P 数据通道断开");
      }
      this.hasSentAnyFrame = true;
      this.dataChannel.send(JSON.stringify({ type: "file-start", fileIndex, generation: gen }));

      let blockOffset = 0;
      let chunkIndex = 0;
      let nextBlockPromise = file.size > 0 ? file.slice(0, Math.min(READ_BLOCK_SIZE, file.size)).arrayBuffer() : null;

      while (blockOffset < file.size) {
        const blockBuffer = await nextBlockPromise;
        if (gen !== this.channelGeneration || this.cancelled || this.finished) return;

        const nextOffset = blockOffset + blockBuffer.byteLength;
        nextBlockPromise =
          nextOffset < file.size
            ? file.slice(nextOffset, Math.min(nextOffset + READ_BLOCK_SIZE, file.size)).arrayBuffer()
            : null;

        const blockView = new Uint8Array(blockBuffer);
        for (let pos = 0; pos < blockView.byteLength; pos += payloadChunkSize) {
          await this.waitIfPaused(gen);
          await this.waitForBackpressure(gen);
          if (gen !== this.channelGeneration || this.cancelled || this.finished) return;

          if (!this.dataChannel || this.dataChannel.readyState !== "open") {
            throw new Error("P2P 数据通道断开");
          }
          const end = Math.min(pos + payloadChunkSize, blockView.byteLength);
          const sliceView = blockView.subarray(pos, end);
          const frame = encodeChunkFrame(fileIndex, chunkIndex, sliceView);
          this.dataChannel.send(frame);

          chunkIndex += 1;
          this.enqueuedBytes += sliceView.byteLength;
        }

        blockOffset = nextOffset;
      }

      await this.waitForBackpressure(gen);
      if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
      if (!this.dataChannel || this.dataChannel.readyState !== "open") {
        throw new Error("P2P 数据通道断开");
      }
      this.dataChannel.send(JSON.stringify({ type: "file-end", fileIndex, expectedBytes: file.size, generation: gen }));
    }

    await this.waitForBackpressure(gen);
    if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
    if (!this.dataChannel || this.dataChannel.readyState !== "open") {
      throw new Error("P2P 数据通道断开");
    }
    this.dataChannel.send(JSON.stringify({ type: "session-end", generation: gen }));
    this.allDataSent = true;
    this.enterAwaitingAck();
  }

  handleCtrlMessage(msg, gen) {
    if (gen !== this.channelGeneration) return;
    if (msg.type === "pause") {
      this.paused = true;
      this.emitProgress("paused");
      return;
    }
    if (msg.type === "resume") {
      this.paused = false;
      this.releaseResumeWaiters();
      this.emitProgress("transferring");
      return;
    }
    if (msg.type === "rx-pause") {
      this.rxPaused = true;
      return;
    }
    if (msg.type === "rx-resume") {
      this.rxPaused = false;
      this.releaseResumeWaiters();
      return;
    }
    if (msg.type === "cancel") {
      this.cancel(false);
    }
  }

  recordSavedFileMeta(fileIndex, fileMeta, writer) {
    const info = {
      fileIndex,
      originalName: fileMeta.name,
      originalRelativePath: fileMeta.relative_path || fileMeta.name,
      savedName: writer.savedName || fileMeta.name,
      savedRelativePath: writer.savedRelativePath || writer.savedName || fileMeta.name,
      renamed: Boolean(writer.renamed),
      tier: writer.tier,
    };
    const existingIdx = this.savedFiles.findIndex((item) => item.fileIndex === fileIndex);
    if (existingIdx >= 0) {
      this.savedFiles[existingIdx] = info;
    } else {
      this.savedFiles.push(info);
    }
  }

  enqueueDataMarker(msg, gen) {
    if (msg.type === "file-start") {
      this.writeChain = this.writeChain
        .then(async () => {
          if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
          const fileMeta = this.filesMeta[msg.fileIndex];
          if (!fileMeta) {
            throw new Error(`非法的文件索引 ${msg.fileIndex}`);
          }
          if (this.committedFileIndexes.has(msg.fileIndex)) {
            return;
          }
          this.currentFileIndex = msg.fileIndex;
          this.activeFileIndex = msg.fileIndex;
          this.expectedChunkIndex = 0;
          this.activeFileReceivedBytes = 0;

          const writer = await this.createFileWriterFn({
            fileMeta,
            target: this.saveTarget,
            conflictPolicy: this.conflictPolicy,
            batchReserved: this.batchReserved,
            sessionId: this.sessionId,
            fileIndex: msg.fileIndex,
            onFileReady: this.onFileReady,
            preferredTier: this.preferredTier,
            memoryBudget: this.memoryBudget,
            opfsRootOverride: this.opfsRootOverride,
          });
          if (gen !== this.channelGeneration || this.cancelled || this.finished || this.terminalConfirmed) {
            await writer.abort().catch(() => {});
            return;
          }
          this.activeWriter = writer;
          this.recordSavedFileMeta(msg.fileIndex, fileMeta, writer);

          // 异步创建写入器返回后须核对实际通道状态：若通道已断开则保留可续传写入器但不启动进度定时器
          const dcOpen = Boolean(this.dataChannel && this.dataChannel.readyState === "open");
          if (dcOpen && !this.interruptedAwaitingResume) {
            if (!this.progressTimer) {
              this.startedAt = Date.now();
              this.speedSamples = [{ ts: this.startedAt, bytes: 0 }];
              this.startProgressTicker();
            }
            this.emitProgress("transferring");
          } else {
            this.stopProgressTicker();
            this.interruptedAwaitingResume = true;
            this.emitProgress("reconnecting");
          }
        })
        .catch((err) => {
          if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
          this.fail(err.message || "打开写入文件失败");
        });
    } else if (msg.type === "file-end") {
      this.writeChain = this.writeChain
        .then(async () => {
          if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
          const fileMeta = this.filesMeta[msg.fileIndex];
          if (!fileMeta) {
            throw new Error(`非法的文件结束索引 ${msg.fileIndex}`);
          }
          if (this.committedFileIndexes.has(msg.fileIndex)) {
            return;
          }
          if (this.activeFileIndex !== msg.fileIndex || !this.activeWriter) {
            throw new Error(`文件 "${fileMeta.name}" 写入状态异常`);
          }
          const writtenBytes = this.activeWriter.getWrittenBytes();
          const expectedBytes = Math.max(0, Number(fileMeta.size) || 0);
          if (writtenBytes !== expectedBytes) {
            throw new Error(
              `文件 "${fileMeta.name}" 字节数校验失败（期望 ${expectedBytes} 字节，实际 ${writtenBytes} 字节）`
            );
          }
          const writer = this.activeWriter;
          this.writerClosing = true;
          try {
            await writer.close();
          } finally {
            this.writerClosing = false;
          }
          // 必须等写入器彻底关闭成功后再清引用，避免关闭失败时无法清理或泄漏目录预约；
          // 即使在关闭期间服务端先裁定取消，只要所有文件均已成功提交落盘，仍立即更新本地文件事实
          this.activeWriter = null;
          this.activeFileIndex = -1;
          this.committedFileIndexes.add(msg.fileIndex);
          this.completedFiles = this.committedFileIndexes.size;
          this.notifyAllLocalFilesCommittedIfReady();
          if (gen === this.channelGeneration && !this.cancelled && !this.finished) {
            this.sendCtrl({ type: "file-ack", fileIndex: msg.fileIndex });
          }
        })
        .catch((err) => {
          if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
          this.fail(err.message || "保存文件失败");
        });
    } else if (msg.type === "session-end") {
      this.writeChain = this.writeChain
        .then(() => {
          if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
          if (this.committedFileIndexes.size !== this.filesMeta.length) {
            throw new Error(
              `接收文件数量不完整（期望 ${this.filesMeta.length} 个，实际完成 ${this.committedFileIndexes.size} 个）`
            );
          }
          this.completeAsReceiver();
        })
        .catch((err) => {
          if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
          this.fail(err.message || "接收校验失败");
        });
    }
  }

  enqueueRawBinary(arrayBuffer, gen) {
    let decoded;
    try {
      decoded = decodeChunkFrame(arrayBuffer);
    } catch (err) {
      this.fail(err.message || "二进制分片帧校验失败");
      return;
    }

    const { fileIndex, chunkIndex, payload } = decoded;
    const len = payload.byteLength;
    this.enqueuedBytes += len;
    this.pendingWriteBytes += len;
    if (!this.sentRxPause && this.pendingWriteBytes >= RX_PAUSE_WATERMARK) {
      this.sentRxPause = true;
      this.sendCtrl({ type: "rx-pause" });
    }

    this.writeChain = this.writeChain
      .then(async () => {
        if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
        const fileMeta = this.filesMeta[fileIndex];
        if (!fileMeta || fileIndex !== this.activeFileIndex || !this.activeWriter) {
          throw new Error(`收到异常文件索引分片 (file=${fileIndex}, active=${this.activeFileIndex})`);
        }
        if (chunkIndex !== this.expectedChunkIndex) {
          throw new Error(`分片序号异常 (file=${fileIndex}, expected=${this.expectedChunkIndex}, got=${chunkIndex})`);
        }
        const expectedSize = Math.max(0, Number(fileMeta.size) || 0);
        if (this.activeFileReceivedBytes + len > expectedSize) {
          throw new Error(`文件 "${fileMeta.name}" 接收字节超出声明长度`);
        }

        await this.activeWriter.write(payload);
        this.expectedChunkIndex += 1;
        this.activeFileReceivedBytes += len;

        this.pendingWriteBytes = Math.max(0, this.pendingWriteBytes - len);
        if (this.sentRxPause && this.pendingWriteBytes <= RX_RESUME_WATERMARK) {
          this.sentRxPause = false;
          this.sendCtrl({ type: "rx-resume" });
        }
      })
      .catch((err) => {
        if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
        this.fail(err.message || "写入文件失败");
      });
  }

  /**
   * 发送端发起断点核对（尚不启动中继，仅当接收端确认存在缺口时才切中继）：
   * 1. 立即提升 channelGeneration 停止旧发送循环并关闭旧连接
   * 2. 向接收端请求已提交文件清单与当前已刷盘偏移
   */
  initiateResumeToRelay({ keepAwaitingStatus = false, probeToken = null } = {}) {
    if (
      this.role !== "sender" ||
      this.finished ||
      this.cancelled ||
      this.terminalConfirmed ||
      this.hasLocalTerminalReport
    ) {
      this.probeInFlight = false;
      this.reconciling = false;
      return;
    }
    const token = probeToken !== null ? probeToken : ++this.activeProbeToken;
    const nextGen = ++this.channelGeneration;
    this.stopProgressTicker();
    this.clearFallbackTimer();
    this.clearResumeAckTimer();
    this.closePeerConnection();
    this.paused = false;
    this.rxPaused = false;
    this.releaseResumeWaiters();
    this.emitProgress(keepAwaitingStatus ? "awaiting_ack" : "reconnecting");

    const sent = this.sendSignal({
      type: "transfer:resume_request",
      to: this.peerId,
      sessionId: this.sessionId,
      generation: nextGen,
    });

    if (sent === false) {
      // 数据与信令同时断开：保持会话存活，等待 welcome 重连后自动再次核对，绝不提前判失败
      this.probeInFlight = false;
      this.reconciling = false;
      this.emitProgress(this.allDataSent ? "unconfirmed" : "reconnecting");
      return;
    }

    this.resumeAckTimer = setTimeout(async () => {
      if (
        token !== this.activeProbeToken ||
        nextGen !== this.channelGeneration ||
        this.finished ||
        this.cancelled ||
        this.terminalConfirmed ||
        this.hasLocalTerminalReport
      ) {
        return;
      }

      if (typeof this.checkServerResultFn === "function") {
        const serverRes = await this.checkServerResultFn(this.sessionId).catch(() => null);
        // 异步查询返回后必须核对本轮探询是否仍拥有处理权，防止迟到查询覆写已恢复的中继或取消态
        if (
          token !== this.activeProbeToken ||
          this.finished ||
          this.cancelled ||
          this.terminalConfirmed ||
          this.hasLocalTerminalReport
        ) {
          return;
        }
        if (serverRes && serverRes.expired) {
          this.activeProbeToken += 1;
          this.pendingWakeupAfterProbe = false;
          this.probeInFlight = false;
          this.reconciling = false;
          this.interruptedAwaitingResume = false;
          this.terminalConfirmed = true;
          this.finished = true;
          this.destroy();
          this.emitProgress("expired");
          return;
        }
        if (serverRes && ["completed", "failed", "cancelled", "rejected"].includes(serverRes.status)) {
          this.dispatchServerTerminalResult(serverRes);
          return;
        }
      }

      if (token !== this.activeProbeToken || this.finished || this.cancelled || this.terminalConfirmed) {
        return;
      }

      if (this.pendingWakeupAfterProbe && !this.hasLocalTerminalReport && this.files.length > 0) {
        // 探询在途期间收到对端上线唤醒：消费合并后的待处理唤醒并以新代次补问一次
        this.pendingWakeupAfterProbe = false;
        this.probeInFlight = false;
        this.reconciling = false;
        this.reconcileAfterDisconnect(this.channelGeneration, "消费探询期间到来的对端唤醒");
        return;
      }

      this.probeInFlight = false;
      this.reconciling = false;
      this.emitProgress("unconfirmed");
    }, this.resumeAckTimeoutMs);
  }

  /**
   * 接收端响应断点核对：
   * 1. 若全部文件已提交（含已落盘关闭但回执延迟，或唯独 session-end 丢失），直接幂等补发完成回执并回复 allCommitted=true
   * 2. 否则等待已入队写队列排空并 flush 合并缓冲，返回当前文件索引与已成功落盘偏移
   */
  async handleResumeRequest(msg) {
    if (this.role !== "receiver" || this.cancelled) return;
    const gen = Number(msg.generation);
    if (!Number.isInteger(gen) || gen <= this.channelGeneration || gen <= this.pendingResumeGeneration) return;

    // 所有文件已提交完成时（即使本地已进入 finished 等待服务端确认），仍须响应核对并重发完成回执，防止发送端误切中继
    if (this.committedFileIndexes.size === this.filesMeta.length) {
      this.pendingResumeGeneration = gen;
      this.channelGeneration = gen;
      if (this.pendingReceipt) {
        this.sendSignal(this.pendingReceipt);
      } else {
        this.completeAsReceiver();
      }
      this.sendSignal({
        type: "transfer:resume_ack",
        to: this.peerId,
        sessionId: this.sessionId,
        generation: gen,
        fileIndex: this.filesMeta.length,
        offset: 0,
        committedFiles: Array.from(this.committedFileIndexes),
        allCommitted: true,
        writerReset: false,
      });
      return;
    }

    if (this.finished) return;

    this.pendingResumeGeneration = gen;
    this.stopProgressTicker();
    this.clearFallbackTimer();
    // 先断开旧连接停止继续接收新帧，再等待已入队的旧写队列完全排空，最后切换到新世代
    this.closePeerConnection();
    this.pendingWriteBytes = 0;
    this.sentRxPause = false;
    this.emitProgress("reconnecting");

    await this.writeChain.catch(() => {});
    if (this.cancelled || gen !== this.pendingResumeGeneration) return;

    this.channelGeneration = gen;

    // 排空后若所有文件恰好已全部提交（例如唯独 session-end 未到达），直接补发完成回执且不切中继
    if (this.committedFileIndexes.size === this.filesMeta.length) {
      if (this.pendingReceipt) {
        this.sendSignal(this.pendingReceipt);
      } else {
        this.completeAsReceiver();
      }
      this.sendSignal({
        type: "transfer:resume_ack",
        to: this.peerId,
        sessionId: this.sessionId,
        generation: gen,
        fileIndex: this.filesMeta.length,
        offset: 0,
        committedFiles: Array.from(this.committedFileIndexes),
        allCommitted: true,
        writerReset: false,
      });
      return;
    }

    if (this.finished) return;

    let resumeFileIndex = this.findNextUncommittedFileIndex();
    let resumeOffset = 0;
    let writerReset = false;

    if (this.activeWriter && this.activeFileIndex >= 0 && !this.committedFileIndexes.has(this.activeFileIndex)) {
      resumeFileIndex = this.activeFileIndex;
      if (this.activeWriter.isUsable()) {
        try {
          await this.activeWriter.flush();
          resumeOffset = this.activeWriter.getWrittenBytes();
        } catch {
          await this.activeWriter.abort().catch(() => {});
          this.activeWriter = null;
          this.activeFileIndex = -1;
          resumeOffset = 0;
          writerReset = true;
        }
      } else {
        await this.activeWriter.abort().catch(() => {});
        this.activeWriter = null;
        this.activeFileIndex = -1;
        resumeOffset = 0;
        writerReset = true;
      }
    }

    if (this.cancelled || this.finished || gen !== this.channelGeneration) return;
    if (writerReset && typeof this.onNotice === "function") {
      this.onNotice("原写入句柄已失效，当前文件将按防覆盖规则重新接收");
    }

    this.sendSignal({
      type: "transfer:resume_ack",
      to: this.peerId,
      sessionId: this.sessionId,
      generation: gen,
      fileIndex: resumeFileIndex,
      offset: resumeOffset,
      committedFiles: Array.from(this.committedFileIndexes),
      allCommitted: false,
      writerReset,
    });
  }

  async handleResumeAck(msg) {
    if (
      this.role !== "sender" ||
      this.finished ||
      this.cancelled ||
      this.terminalConfirmed ||
      this.hasLocalTerminalReport
    ) {
      return;
    }
    const gen = Number(msg.generation);
    if (gen !== this.channelGeneration) return;
    // 收到有效回执，立即撤销旧超时探询的处理权并清除待处理唤醒
    this.activeProbeToken += 1;
    this.pendingWakeupAfterProbe = false;
    this.clearResumeAckTimer();
    this.probeInFlight = false;
    this.reconciling = false;

    const committedFiles = Array.isArray(msg.committedFiles) ? msg.committedFiles : [];
    const committedSet = new Set(committedFiles);
    if (msg.allCommitted || committedSet.size >= this.files.length) {
      // 接收端已完整提交所有文件：零中继上传，保持等待服务端确认回执
      this.interruptedAwaitingResume = false;
      this.allDataSent = true;
      this.enterAwaitingAck();
      return;
    }

    if (!this.relayEnabled) {
      this.fail("P2P 中断且存在未完成字节，但服务端未开启流式中继");
      return;
    }

    this.interruptedAwaitingResume = false;
    this.awaitingAck = false;
    this.allDataSent = false;
    this.clearAckTimer();
    await this.switchToRelay({
      startFileIndex: Number(msg.fileIndex) || 0,
      startOffset: Math.max(0, Number(msg.offset) || 0),
      committedFiles,
      generation: gen,
    });
  }

  findNextUncommittedFileIndex() {
    for (let i = 0; i < this.filesMeta.length; i += 1) {
      if (!this.committedFileIndexes.has(i)) {
        return i;
      }
    }
    return this.filesMeta.length;
  }

  computeCommittedBaseBytes(committedSet, startFileIndex, startOffset) {
    let bytes = 0;
    for (let i = 0; i < this.filesMeta.length; i += 1) {
      if (committedSet.has(i)) {
        bytes += Math.max(0, Number(this.filesMeta[i].size) || 0);
      } else if (i === startFileIndex) {
        bytes += Math.max(0, Number(startOffset) || 0);
      }
    }
    return Math.min(this.totalBytes, bytes);
  }

  /**
   * 切入 Egg 零落盘 HTTP 流式中继（支持从首字节发送或从双方确认的断点续传）
   */
  async switchToRelay({ startFileIndex = 0, startOffset = 0, committedFiles = [], generation = null } = {}) {
    if (this.finished || this.cancelled) return;
    const gen = generation !== null ? Number(generation) : ++this.channelGeneration;
    this.channelGeneration = gen;
    this.activeProbeToken += 1;
    this.pendingWakeupAfterProbe = false;
    this.probeInFlight = false;
    this.reconciling = false;
    this.interruptedAwaitingResume = false;
    this.clearFallbackTimer();
    this.clearResumeAckTimer();
    this.closePeerConnection();
    this.transportMode = TRANSPORT_MODE.RELAY_STREAM;

    const committedSet = new Set(committedFiles);
    const initialDoneBytes = this.computeCommittedBaseBytes(committedSet, startFileIndex, startOffset);
    this.enqueuedBytes = initialDoneBytes;
    this.transferredBytes = initialDoneBytes;
    if (!this.startedAt) {
      this.startedAt = Date.now();
    }
    this.speedSamples = [{ ts: Date.now(), bytes: initialDoneBytes }];
    this.relayAbortController = new AbortController();
    this.startProgressTicker();
    this.emitProgress("transferring");

    this.sendSignal({
      type: "relay:ready",
      to: this.peerId,
      sessionId: this.sessionId,
      generation: gen,
      fileCount: this.files.length,
      startFileIndex,
      startOffset,
      committedFiles: Array.from(committedSet),
    });

    try {
      let finishedBytes = initialDoneBytes;
      for (let i = 0; i < this.files.length; i += 1) {
        if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
        if (committedSet.has(i)) continue;

        this.currentFileIndex = i;
        const { file } = this.files[i];
        const offset = i === startFileIndex ? startOffset : 0;
        const remainingBytes = Math.max(0, file.size - offset);
        const baseBytes = finishedBytes;

        await this.uploadRelayFileFn({
          sessionId: this.sessionId,
          fileIndex: i,
          attempt: gen,
          offset,
          file,
          signal: this.relayAbortController.signal,
          onProgress: (loaded) => {
            if (gen === this.channelGeneration) {
              this.enqueuedBytes = Math.min(this.totalBytes, baseBytes + loaded);
            }
          },
        });

        if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
        finishedBytes += remainingBytes;
        this.enqueuedBytes = Math.min(this.totalBytes, finishedBytes);
      }

      if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
      this.allDataSent = true;
      this.enterAwaitingAck();
    } catch (err) {
      if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
      this.fail(err.message || "流式中继上传失败");
    }
  }

  /**
   * 接收端通过 HTTP 流式中继接收（支持接续已有写入器断点续传）
   */
  async receiveFromRelay({ generation = null, startFileIndex = 0, startOffset = 0, committedFiles = [] } = {}) {
    if (this.finished || this.cancelled) return;
    this.peerActivitySeen = true;
    const gen = generation !== null ? Number(generation) : this.channelGeneration + 1;
    if (gen < this.channelGeneration) return;
    this.channelGeneration = gen;
    this.clearFallbackTimer();
    this.closePeerConnection();
    this.transportMode = TRANSPORT_MODE.RELAY_STREAM;

    for (const idx of committedFiles) {
      this.committedFileIndexes.add(idx);
    }
    this.completedFiles = this.committedFileIndexes.size;

    const initialDoneBytes = this.computeCommittedBaseBytes(this.committedFileIndexes, startFileIndex, startOffset);
    this.enqueuedBytes = initialDoneBytes;
    this.transferredBytes = initialDoneBytes;
    if (!this.startedAt) {
      this.startedAt = Date.now();
    }
    this.speedSamples = [{ ts: Date.now(), bytes: initialDoneBytes }];
    this.relayAbortController = new AbortController();
    this.startProgressTicker();
    this.emitProgress("transferring");

    try {
      for (let i = 0; i < this.filesMeta.length; i += 1) {
        if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
        if (this.committedFileIndexes.has(i)) continue;

        this.currentFileIndex = i;
        const fileMeta = this.filesMeta[i];
        const expectedTotalSize = Math.max(0, Number(fileMeta.size) || 0);
        const offset = i === startFileIndex ? Math.max(0, Number(startOffset) || 0) : 0;
        const expectedRemaining = expectedTotalSize - offset;
        if (expectedRemaining < 0) {
          throw new Error(`文件 "${fileMeta.name}" 续传偏移异常`);
        }

        let writer;
        const canReuseActiveWriter =
          this.activeWriter &&
          this.activeFileIndex === i &&
          this.activeWriter.isUsable() &&
          this.activeWriter.getWrittenBytes() === offset;
        if (canReuseActiveWriter) {
          writer = this.activeWriter;
        } else if (offset > 0) {
          throw new Error(`文件 "${fileMeta.name}" 原写入句柄已失效，无法从断点继续，请重新接收`);
        } else {
          if (this.activeWriter) {
            await this.activeWriter.abort().catch(() => {});
            this.activeWriter = null;
            this.activeFileIndex = -1;
          }
          writer = await this.createFileWriterFn({
            fileMeta,
            target: this.saveTarget,
            conflictPolicy: this.conflictPolicy,
            batchReserved: this.batchReserved,
            sessionId: this.sessionId,
            fileIndex: i,
            onFileReady: this.onFileReady,
            preferredTier: this.preferredTier,
            memoryBudget: this.memoryBudget,
            opfsRootOverride: this.opfsRootOverride,
          });
          this.activeWriter = writer;
          this.activeFileIndex = i;
          this.recordSavedFileMeta(i, fileMeta, writer);
        }

        const url = getRelayDownloadUrl(this.sessionId, i, { attempt: gen, offset });
        if (typeof this.fetchFn !== "function") {
          throw new Error("当前环境不支持 fetch 下载");
        }
        const response = await this.fetchFn(url, {
          signal: this.relayAbortController.signal,
          credentials: "same-origin",
        });
        if (!response.ok) {
          throw new Error(`流式中继下载失败 (HTTP ${response.status})`);
        }

        const contentLengthHeader =
          response.headers && response.headers.get ? response.headers.get("content-length") : null;
        if (contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader)) {
          if (Number(contentLengthHeader) !== expectedRemaining) {
            throw new Error(
              `文件 "${fileMeta.name}" 响应长度异常（期望剩余 ${expectedRemaining} 字节，响应 ${contentLengthHeader} 字节）`
            );
          }
        }

        let streamedBytes = 0;
        if (response.body && typeof response.body.getReader === "function") {
          const reader = response.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (gen !== this.channelGeneration || this.cancelled || this.finished) {
              await reader.cancel().catch(() => {});
              return;
            }
            streamedBytes += value.byteLength;
            if (offset + streamedBytes > expectedTotalSize) {
              await reader.cancel().catch(() => {});
              throw new Error(`文件 "${fileMeta.name}" 中继接收字节超出清单大小`);
            }
            await writer.write(value);
            this.enqueuedBytes = Math.min(this.totalBytes, this.enqueuedBytes + value.byteLength);
          }
        } else {
          // 缺少流式读取能力时，大文件绝对禁止整包 arrayBuffer() 防止 OOM
          if (expectedRemaining >= BLOB_SAFE_LIMIT_BYTES || !this.memoryBudget.canAllocate(expectedRemaining)) {
            throw new Error(
              "当前浏览器不支持流式下载响应，无法接收 200 MiB 及以上或超出内存预算的文件，请改用内网 HTTPS 下的 Chrome / Edge"
            );
          }
          const bytes = new Uint8Array(await response.arrayBuffer());
          if (bytes.byteLength >= BLOB_SAFE_LIMIT_BYTES) {
            throw new Error("实际响应字节达到或超过 200 MiB 内存安全上限，已中止接收");
          }
          streamedBytes = bytes.byteLength;
          if (offset + streamedBytes !== expectedTotalSize) {
            throw new Error(
              `文件 "${fileMeta.name}" 接收字节不完整（期望 ${expectedTotalSize} 字节，实际 ${offset + streamedBytes} 字节）`
            );
          }
          await writer.write(bytes);
          this.enqueuedBytes = Math.min(this.totalBytes, this.enqueuedBytes + bytes.byteLength);
        }

        const totalWritten = writer.getWrittenBytes();
        if (totalWritten !== expectedTotalSize) {
          throw new Error(
            `文件 "${fileMeta.name}" 落盘字节不完整（期望 ${expectedTotalSize} 字节，实际 ${totalWritten} 字节）`
          );
        }
        this.writerClosing = true;
        try {
          await writer.close();
        } finally {
          this.writerClosing = false;
        }
        this.activeWriter = null;
        this.activeFileIndex = -1;
        this.committedFileIndexes.add(i);
        this.completedFiles = this.committedFileIndexes.size;
        this.notifyAllLocalFilesCommittedIfReady();
      }

      if (gen !== this.channelGeneration || this.cancelled || this.finished) return;
      if (this.committedFileIndexes.size !== this.filesMeta.length) {
        throw new Error("仍有文件未完成写入校验");
      }
      this.completeAsReceiver();
    } catch (err) {
      if (gen !== this.channelGeneration) return;
      if (this.activeWriter) {
        await this.activeWriter.abort().catch(() => {});
        this.activeWriter = null;
        this.activeFileIndex = -1;
      }
      if (!this.cancelled && !this.finished) {
        this.fail(err.message || "流式中继接收失败");
      }
    }
  }

  enterAwaitingAck() {
    if (this.finished || this.cancelled || this.terminalConfirmed) return;
    this.awaitingAck = true;
    this.stopProgressTicker();
    this.clearFallbackTimer();
    this.clearResumeAckTimer();
    this.transferredBytes = this.totalBytes;
    this.speedBps = 0;
    this.emitProgress("awaiting_ack");

    this.clearAckTimer();
    this.ackTimer = setTimeout(async () => {
      if (this.finished || this.cancelled || this.terminalConfirmed) return;
      if (this.transportMode === TRANSPORT_MODE.P2P_WEBRTC && !this.reconciling) {
        await this.reconcileAfterDisconnect(this.channelGeneration, "等待回执超时，核对接收端断点");
        return;
      }
      if (typeof this.onAckTimeout === "function") {
        this.onAckTimeout(this.sessionId);
      } else {
        this.emitProgress("unconfirmed");
      }
    }, this.ackTimeoutMs);
  }

  resolveDeliveryMode() {
    if (this.savedFiles.length > 0 && this.savedFiles.every((item) => item.tier === "fs-access")) {
      return "saved";
    }
    if (this.savedFiles.some((item) => item.tier === "opfs" || item.tier === "blob")) {
      return "downloaded";
    }
    return this.saveTarget && this.saveTarget.handle ? "saved" : "downloaded";
  }

  completeAsReceiver() {
    if (this.cancelled || this.terminalConfirmed || this.hasLocalTerminalReport) return;
    this.interruptedAwaitingResume = false;
    const deliveryMode = this.resolveDeliveryMode();
    this.localFileState = deliveryMode;
    const totalSeconds = Math.max(0.1, (Date.now() - this.startedAt) / 1000);
    const avgSpeedBps = Math.round(this.totalBytes / totalSeconds);

    const receipt = this.pendingReceipt || {
      type: "transfer:complete",
      to: this.peerId,
      sessionId: this.sessionId,
      transportMode: this.transportMode,
      deliveryMode,
      avgSpeedBps,
    };
    this.pendingReceipt = receipt;
    if (typeof this.onPendingReport === "function") {
      this.onPendingReport(receipt);
    }

    this.sendSignal(receipt);

    if (!this.finished) {
      this.finalizeLocalComplete({
        deliveryMode: receipt.deliveryMode,
        transportMode: receipt.transportMode,
        avgSpeedBps: receipt.avgSpeedBps,
      });
    }
  }

  /**
   * 消费服务端权威裁定终态：
   * - 首次服务端终态优先于本地操作（即使本地曾显示完成/取消/失败，也须统一收敛到服务端结果）
   * - 一旦 terminalConfirmed=true，后续重复/迟到回执不得再改写终态
   */
  handleAuthoritativeResult(result) {
    if (!result || this.terminalConfirmed) return;
    const status = result.status;
    this.activeProbeToken += 1;
    this.pendingWakeupAfterProbe = false;
    this.probeInFlight = false;
    this.reconciling = false;
    this.interruptedAwaitingResume = false;

    if (status === "completed") {
      this.terminalConfirmed = true;
      this.cancelled = false;
      this.finalizeLocalComplete({
        deliveryMode: result.deliveryMode || result.delivery_mode || this.deliveryMode || "saved",
        transportMode: result.transportMode || result.transport_mode || this.transportMode,
        avgSpeedBps:
          typeof result.avgSpeedBps === "number"
            ? result.avgSpeedBps
            : typeof result.avg_speed_bps === "number"
              ? result.avg_speed_bps
              : undefined,
        recordSaved: result.recordSaved !== undefined ? result.recordSaved : result.record_saved,
        recordError: result.recordError || "",
        forceServerOverride: true,
      });
    } else if (status === "failed") {
      this.terminalConfirmed = true;
      this.fail(result.errorMessage || result.error_message || "对方处理失败", {
        notifyPeer: false,
        forceServerOverride: true,
        recordSaved: result.recordSaved !== undefined ? result.recordSaved : result.record_saved,
        recordError: result.recordError || "",
      });
    } else if (status === "cancelled") {
      this.terminalConfirmed = true;
      this.cancel(false, "", { forceServerOverride: true });
    } else if (status === "rejected") {
      this.terminalConfirmed = true;
      this.finished = true;
      this.destroy();
      this.emitProgress("rejected");
    }
  }

  pause() {
    if (this.transportMode !== TRANSPORT_MODE.P2P_WEBRTC || this.paused || this.awaitingAck) return;
    this.paused = true;
    this.sendCtrl({ type: "pause" });
    this.emitProgress("paused");
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    this.sendCtrl({ type: "resume" });
    this.releaseResumeWaiters();
    this.emitProgress("transferring");
  }

  releaseResumeWaiters() {
    if (this.paused || this.rxPaused) return;
    const list = this.resumeWaiters.splice(0);
    for (const resolve of list) resolve();
  }

  cancel(notifyPeer = true, reason = "用户取消", { forceServerOverride = false } = {}) {
    if (!forceServerOverride && (this.cancelled || this.finished)) return;
    this.cancelled = true;
    this.activeProbeToken += 1;
    this.pendingWakeupAfterProbe = false;
    this.probeInFlight = false;
    this.reconciling = false;
    this.interruptedAwaitingResume = false;
    this.channelGeneration += 1;
    this.paused = false;
    this.rxPaused = false;
    this.releaseResumeWaiters();
    if (notifyPeer) {
      this.hasLocalTerminalReport = true;
      const report = {
        type: "transfer:cancel",
        to: this.peerId,
        sessionId: this.sessionId,
        reason: reason || "用户取消",
      };
      if (typeof this.onPendingReport === "function") {
        this.onPendingReport(report);
      }
      this.sendCtrl({ type: "cancel" });
      this.sendSignal(report);
    } else {
      this.terminalConfirmed = true;
    }
    if (this.relayAbortController) {
      this.relayAbortController.abort();
    }
    if (this.activeWriter && !this.writerClosing) {
      this.activeWriter.abort().catch(() => {});
      this.activeWriter = null;
      this.activeFileIndex = -1;
    }
    this.destroy();
    this.emitProgress("cancelled");
  }

  sampleRealtimeBytes() {
    if (this.role === "sender" && this.transportMode === TRANSPORT_MODE.P2P_WEBRTC && this.dataChannel) {
      const wireSent = Math.max(0, this.enqueuedBytes - this.dataChannel.bufferedAmount);
      return Math.min(this.totalBytes, Math.max(this.transferredBytes, wireSent));
    }
    return Math.min(this.totalBytes, Math.max(this.transferredBytes, this.enqueuedBytes));
  }

  startProgressTicker() {
    this.stopProgressTicker();
    this.progressTimer = setInterval(() => {
      if (this.finished || this.cancelled || this.awaitingAck) {
        this.stopProgressTicker();
        return;
      }
      const now = Date.now();
      const currentBytes = this.sampleRealtimeBytes();
      this.transferredBytes = currentBytes;

      if (this.paused) {
        this.speedBps = 0;
        this.speedSamples = [{ ts: now, bytes: currentBytes }];
        this.emitProgress("paused");
        return;
      }

      this.speedSamples.push({ ts: now, bytes: currentBytes });
      while (this.speedSamples.length > 2 && now - this.speedSamples[0].ts > SPEED_WINDOW_MS) {
        this.speedSamples.shift();
      }

      const oldest = this.speedSamples[0];
      const spanMs = now - oldest.ts;
      if (spanMs >= 150) {
        const deltaBytes = Math.max(0, currentBytes - oldest.bytes);
        this.speedBps = Math.round((deltaBytes * 1000) / spanMs);
      }

      this.emitProgress("transferring");
    }, PROGRESS_TICK_MS);
  }

  stopProgressTicker() {
    if (this.progressTimer) {
      clearInterval(this.progressTimer);
      this.progressTimer = null;
    }
  }

  emitProgress(status) {
    const progress =
      this.totalBytes > 0 ? Math.min(100, Number(((this.transferredBytes / this.totalBytes) * 100).toFixed(1))) : 100;
    if (typeof this.onUpdate === "function") {
      this.onUpdate({
        sessionId: this.sessionId,
        status,
        transportMode: this.transportMode,
        transferredBytes: this.transferredBytes,
        totalBytes: this.totalBytes,
        progress,
        speedBps: this.speedBps,
        currentFileIndex: this.currentFileIndex,
        deliveryMode: this.deliveryMode,
        localFileState: this.localFileState,
        savedFiles: this.savedFiles.slice(),
      });
    }
  }

  finalizeLocalComplete({
    deliveryMode,
    transportMode,
    avgSpeedBps,
    recordSaved,
    recordError,
    forceServerOverride = false,
  } = {}) {
    if (!forceServerOverride && (this.finished || this.cancelled)) return;
    this.finished = true;
    this.probeInFlight = false;
    this.reconciling = false;
    this.deliveryMode = deliveryMode || this.deliveryMode || "saved";
    if (transportMode) {
      this.transportMode = transportMode;
    }
    const totalSeconds = Math.max(0.1, (Date.now() - this.startedAt) / 1000);
    const finalSpeed =
      typeof avgSpeedBps === "number" && avgSpeedBps >= 0 ? avgSpeedBps : Math.round(this.totalBytes / totalSeconds);
    this.speedBps = finalSpeed;
    this.transferredBytes = this.totalBytes;
    this.emitProgress("completed");
    this.destroy();
    if (typeof this.onComplete === "function") {
      this.onComplete({
        sessionId: this.sessionId,
        transportMode: this.transportMode,
        deliveryMode: this.deliveryMode,
        localFileState: this.localFileState,
        avgSpeedBps: finalSpeed,
        savedFiles: this.savedFiles.slice(),
        recordSaved,
        recordError,
      });
    }
  }

  fail(message, { notifyPeer = true, forceServerOverride = false, recordSaved, recordError } = {}) {
    if (!forceServerOverride && (this.finished || this.cancelled)) return;
    this.finished = true;
    this.activeProbeToken += 1;
    this.pendingWakeupAfterProbe = false;
    this.probeInFlight = false;
    this.reconciling = false;
    this.interruptedAwaitingResume = false;
    this.channelGeneration += 1;
    if (this.relayAbortController) {
      this.relayAbortController.abort();
    }
    if (this.activeWriter && !this.writerClosing) {
      this.activeWriter.abort().catch(() => {});
      this.activeWriter = null;
      this.activeFileIndex = -1;
    }
    if (notifyPeer) {
      this.hasLocalTerminalReport = true;
      const report = {
        type: "transfer:fail",
        to: this.peerId,
        sessionId: this.sessionId,
        transportMode: this.transportMode,
        message: message || "传输失败",
      };
      if (typeof this.onPendingReport === "function") {
        this.onPendingReport(report);
      }
      if (typeof this.sendSignal === "function") {
        this.sendSignal(report);
      }
    } else {
      this.terminalConfirmed = true;
    }
    this.destroy();
    if (typeof this.onError === "function") {
      this.onError(message || "传输失败", { recordSaved, recordError });
    }
  }

  closePeerConnection() {
    if (this.ctrlChannel) {
      this.ctrlChannel.onopen = null;
      this.ctrlChannel.onmessage = null;
      this.ctrlChannel.close();
      this.ctrlChannel = null;
    }
    if (this.dataChannel) {
      this.dataChannel.onopen = null;
      this.dataChannel.onmessage = null;
      this.dataChannel.onclose = null;
      this.dataChannel.close();
      this.dataChannel = null;
    }
    if (this.pc) {
      this.pc.onicecandidate = null;
      this.pc.ondatachannel = null;
      this.pc.onconnectionstatechange = null;
      this.pc.close();
      this.pc = null;
    }
  }

  destroy() {
    this.stopProgressTicker();
    this.clearFallbackTimer();
    this.clearResumeAckTimer();
    this.clearAckTimer();
    this.closePeerConnection();
  }
}
