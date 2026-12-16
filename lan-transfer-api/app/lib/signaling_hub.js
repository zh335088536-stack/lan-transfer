"use strict";

const { URL } = require("node:url");
const crypto = require("node:crypto");
const { WebSocketServer, WebSocket } = require("ws");
const {
  MAX_TRANSFER_FILE_COUNT,
  REDIS,
  SESSION_STATUS,
  TERMINAL_SESSION_STATUSES,
  TRANSFER_TYPE,
  TRANSPORT_MODE,
} = require("../enum/transfer");
const { extractClientIp, extractSubnetKey, parseUserAgent } = require("../utils/transfer_path");
const { verifyWsUpgradeAuth } = require("../utils/device_auth");

const SESSION_SCOPED_SIGNALS = new Set([
  "rtc:offer",
  "rtc:answer",
  "rtc:ice",
  "relay:request",
  "relay:ready",
  "transfer:resume_request",
  "transfer:resume_ack",
]);

class SignalingHub {
  /**
   * @param {Egg.Application} app egg application
   */
  constructor(app) {
    this.app = app;
    this.workerId = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    this.clients = new Map();
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
    this.subClient = null;
    this.upgradeHandler = null;
  }

  async attach(server) {
    await this.initPubSub();

    this.upgradeHandler = (req, socket, head) => {
      const parsedUrl = new URL(req.url, "http://localhost");
      if (parsedUrl.pathname !== "/ws/transfer") {
        return;
      }
      const auth = verifyWsUpgradeAuth(this.app, req);
      if (!auth.ok) {
        socket.write(`HTTP/1.1 ${auth.status} ${auth.reason}\r\n\r\n`);
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.onConnection(ws, req, auth.deviceId);
      });
    };

    server.on("upgrade", this.upgradeHandler);
    this.app.logger.info(`[SignalingHub] 已挂载 /ws/transfer (worker=${this.workerId})`);
  }

  async initPubSub() {
    const workerChannel = `${REDIS.WORKER_CHANNEL_PREFIX}${this.workerId}`;
    this.subClient = this.app.redis.duplicate();
    await this.subClient.subscribe(workerChannel, REDIS.BROADCAST_CHANNEL);
    this.subClient.on("message", (channel, raw) => {
      let envelope;
      try {
        envelope = JSON.parse(raw);
      } catch (err) {
        this.app.logger.warn("[SignalingHub] 忽略非法 Pub/Sub 消息", err.message);
        return;
      }
      if (channel === REDIS.BROADCAST_CHANNEL) {
        this.handleBroadcastEnvelope(envelope);
      } else if (channel === workerChannel) {
        this.deliverLocal(envelope.to, envelope.payload);
      }
    });
  }

  async onConnection(ws, req, deviceId) {
    const ip = extractClientIp(req.headers, req.socket ? req.socket.remoteAddress : "127.0.0.1");
    const subnetKey = extractSubnetKey(ip);
    const uaInfo = parseUserAgent(req.headers["user-agent"] || "");

    const ctx = this.app.createAnonymousContext();
    let nickname = `${uaInfo.os_name}-${uaInfo.browser_name}-${deviceId.slice(0, 4).toUpperCase()}`;
    let authorizedRoom = null;
    try {
      const [dbDevice, room] = await Promise.all([
        ctx.model.Device ? ctx.model.Device.findByPk(deviceId) : null,
        ctx.service && ctx.service.room ? ctx.service.room.getAuthorizedRoom(deviceId) : null,
      ]);
      if (dbDevice && dbDevice.nickname) {
        nickname = dbDevice.nickname;
      }
      authorizedRoom = room;
    } catch (err) {
      this.app.logger.warn("[SignalingHub] 读取设备或房间授权信息失败", err.message);
    }

    // 同设备重连时用自定义关闭码 4001 通知旧标签页停止自动重连，避免后台旧页签抢走信令
    const existing = this.clients.get(deviceId);
    if (existing && existing.ws !== ws) {
      existing.ws.close(4001, "replaced_by_new_connection");
    }

    const meta = {
      id: deviceId,
      nickname,
      device_type: uaInfo.device_type,
      os_name: uaInfo.os_name,
      browser_name: uaInfo.browser_name,
      ip,
      subnet_key: subnetKey,
      room_code: authorizedRoom ? authorizedRoom.code : "",
      room_id: authorizedRoom ? authorizedRoom.id : null,
      worker_id: this.workerId,
      online_at: Date.now(),
    };

    this.clients.set(deviceId, { ws, meta });

    // 先挂好消息、关闭和错误监听并完成在线登记，再发送 welcome；
    // 设备列表广播在 welcome 之后异步触发，确保客户端收到 welcome 即可立即发送有效请求（如 ping / 补报 / 唤醒）
    ws.on("message", (raw) => {
      this.onMessage(deviceId, raw).catch((err) => {
        this.app.logger.error("[SignalingHub] 处理信令消息异常", err);
      });
    });

    ws.on("close", () => {
      const current = this.clients.get(deviceId);
      if (current && current.ws === ws) {
        this.clients.delete(deviceId);
        this.removePresence(current.meta)
          .then(() => this.publishPeerRefresh(current.meta.subnet_key, current.meta.room_code))
          .catch((err) => this.app.logger.error("[SignalingHub] 清理离线设备失败", err));
      }
    });

    ws.on("error", (err) => {
      this.app.logger.warn(`[SignalingHub] WebSocket 连接异常 (${deviceId}): ${err.message}`);
    });

    try {
      await this.registerPresence(meta);
      this.sendJson(ws, {
        type: "welcome",
        device: this.toPublicDevice(meta),
        room: authorizedRoom,
      });
      this.publishPeerRefresh(meta.subnet_key, meta.room_code).catch((err) => {
        this.app.logger.warn("[SignalingHub] 广播在线设备刷新失败", err.message);
      });
    } catch (err) {
      this.app.logger.error("[SignalingHub] 注册在线设备失败", err);
    }
  }

  async onMessage(deviceId, raw) {
    const entry = this.clients.get(deviceId);
    if (!entry) return;

    let msg;
    try {
      msg = JSON.parse(raw.toString("utf8"));
    } catch {
      this.sendJson(entry.ws, { type: "error", message: "信令消息不是合法 JSON" });
      return;
    }

    if (!msg || typeof msg.type !== "string") return;

    if (msg.type === "ping") {
      await this.refreshPresenceTtl(entry.meta);
      if (Array.isArray(msg.activeSessionIds) && msg.activeSessionIds.length > 0 && this.app.transferSessionStore) {
        await this.app.transferSessionStore.touchActiveSessions(deviceId, msg.activeSessionIds);
      }
      if (entry.meta.room_code) {
        const ctx = this.app.createAnonymousContext();
        const stillAuthorized =
          ctx.service && ctx.service.room
            ? await ctx.service.room.getAuthorizedRoom(deviceId, entry.meta.room_code)
            : null;
        if (!stillAuthorized) {
          const prevCode = entry.meta.room_code;
          await this.app.redis.srem(`${REDIS.ROOM_MEMBERS_PREFIX}${prevCode}`, deviceId);
          entry.meta.room_code = "";
          entry.meta.room_id = null;
          await this.registerPresence(entry.meta);
          this.sendJson(entry.ws, { type: "room:closed", room_code: prevCode, reason: "expired" });
          await this.publishPeerRefresh(entry.meta.subnet_key, prevCode);
          await this.publishPeerRefresh(entry.meta.subnet_key, "");
        }
      }
      this.sendJson(entry.ws, { type: "pong", ts: Date.now() });
      return;
    }

    if (msg.type === "device:update") {
      if (typeof msg.nickname === "string" && msg.nickname.trim()) {
        entry.meta.nickname = msg.nickname.trim().slice(0, 64);
        await this.registerPresence(entry.meta);
        await this.publishPeerRefresh(entry.meta.subnet_key, entry.meta.room_code);
      }
      return;
    }

    if (msg.type === "room:join") {
      const requestedCode = typeof msg.room_code === "string" ? msg.room_code.trim().toUpperCase() : "";
      if (!requestedCode) {
        this.sendJson(entry.ws, { type: "room:error", message: "缺少房间号" });
        return;
      }
      const ctx = this.app.createAnonymousContext();
      const authorizedRoom =
        ctx.service && ctx.service.room ? await ctx.service.room.getAuthorizedRoom(deviceId, requestedCode) : null;
      if (!authorizedRoom) {
        this.sendJson(entry.ws, {
          type: "room:error",
          room_code: requestedCode,
          message: "房间成员资格无效或已过期，请重新输入房号与口令加入",
        });
        return;
      }
      const prevCode = entry.meta.room_code;
      if (prevCode && prevCode !== authorizedRoom.code) {
        await this.app.redis.srem(`${REDIS.ROOM_MEMBERS_PREFIX}${prevCode}`, deviceId);
      }
      entry.meta.room_code = authorizedRoom.code;
      entry.meta.room_id = authorizedRoom.id;
      await this.registerPresence(entry.meta);
      this.sendJson(entry.ws, { type: "room:joined", room: authorizedRoom });
      if (prevCode && prevCode !== authorizedRoom.code) {
        await this.publishPeerRefresh(entry.meta.subnet_key, prevCode);
      }
      await this.publishPeerRefresh(entry.meta.subnet_key, authorizedRoom.code);
      return;
    }

    if (msg.type === "room:leave") {
      const prevCode = entry.meta.room_code;
      const ctx = this.app.createAnonymousContext();
      if (ctx.service && ctx.service.room) {
        await ctx.service.room.revokeMembership(deviceId, prevCode);
      }
      if (prevCode) {
        await this.app.redis.srem(`${REDIS.ROOM_MEMBERS_PREFIX}${prevCode}`, deviceId);
        entry.meta.room_code = "";
        entry.meta.room_id = null;
        await this.registerPresence(entry.meta);
        this.sendJson(entry.ws, { type: "room:left", room_code: prevCode });
        await this.publishPeerRefresh(entry.meta.subnet_key, prevCode);
        await this.publishPeerRefresh(entry.meta.subnet_key, "");
      }
      return;
    }

    if (msg.type === "text:send") {
      await this.handleTextSend(entry, msg);
      return;
    }

    if (msg.type === "transfer:request") {
      await this.handleTransferRequest(entry, msg);
      return;
    }

    if (msg.type === "transfer:accept") {
      await this.handleTransferAccept(entry, msg);
      return;
    }

    if (msg.type === "transfer:reject") {
      await this.handleSessionFinalize(entry, msg.sessionId, {
        nextStatus: SESSION_STATUS.REJECTED,
        notifyType: "transfer:reject",
      });
      return;
    }

    if (msg.type === "transfer:cancel") {
      await this.handleSessionFinalize(entry, msg.sessionId, {
        nextStatus: SESSION_STATUS.CANCELLED,
        errorMessage: msg.reason || null,
        notifyType: "transfer:cancel",
      });
      return;
    }

    if (msg.type === "transfer:complete") {
      await this.handleSessionFinalize(entry, msg.sessionId, {
        nextStatus: SESSION_STATUS.COMPLETED,
        transportMode: msg.transportMode,
        avgSpeedBps: msg.avgSpeedBps,
        deliveryMode: msg.deliveryMode || "saved",
      });
      return;
    }

    if (msg.type === "transfer:fail") {
      await this.handleSessionFinalize(entry, msg.sessionId, {
        nextStatus: SESSION_STATUS.FAILED,
        transportMode: msg.transportMode,
        errorMessage: msg.message || msg.errorMessage || "传输失败",
      });
      return;
    }

    if (SESSION_SCOPED_SIGNALS.has(msg.type)) {
      await this.handleSessionScopedSignal(entry, msg);
    }
  }

  async getPeerPresence(targetDeviceId) {
    const data = await this.app.redis.hgetall(`${REDIS.DEVICE_PREFIX}${targetDeviceId}`);
    if (!data || !data.id) return null;
    return data;
  }

  async handleTextSend(entry, msg) {
    if (typeof msg.to !== "string" || !msg.to || typeof msg.text !== "string" || !msg.text.trim()) {
      this.sendJson(entry.ws, { type: "error", message: "缺少目标设备或文本内容" });
      return;
    }
    const targetPresence = await this.getPeerPresence(msg.to);
    const sessionId =
      typeof msg.sessionId === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(msg.sessionId)
        ? msg.sessionId
        : crypto.randomUUID();
    const text = msg.text.trim();
    const byteSize = Buffer.byteLength(text, "utf8");

    if (!targetPresence) {
      this.sendJson(entry.ws, {
        type: "transfer:peer_offline",
        sessionId,
        to: msg.to,
        message: "对方设备已离线或连接已断开，请让对方刷新页面后重试",
      });
      return;
    }

    // 先原子创建会话再投递，确保重复 sessionId 不会导致对方重复收到文本消息
    const createRes = await this.app.transferSessionStore.create({
      sessionId,
      senderDeviceId: entry.meta.id,
      senderNickname: entry.meta.nickname,
      senderIp: entry.meta.ip,
      receiverDeviceId: targetPresence.id,
      receiverNickname: targetPresence.nickname,
      receiverIp: targetPresence.ip,
      roomId: entry.meta.room_id || null,
      roomCode: entry.meta.room_code || "",
      transferType: TRANSFER_TYPE.TEXT,
      transportMode: TRANSPORT_MODE.P2P_WEBRTC,
      filesMeta: [{ name: "快捷文本", relative_path: null, size: byteSize, mime: "text/plain" }],
      status: SESSION_STATUS.COMPLETED,
      deliveryMode: "delivered",
      avgSpeedBps: 0,
    });

    if (createRes.conflict) {
      this.sendJson(entry.ws, { type: "error", sessionId, message: "会话 ID 冲突，请重新发送" });
      return;
    }
    if (!createRes.created) {
      this.sendJson(entry.ws, {
        type: "text:ack",
        sessionId,
        recordSaved: Boolean(createRes.session && createRes.session.recordSaved),
        recordError: "",
      });
      return;
    }

    const delivered = await this.routeToDevice(msg.to, {
      type: "text:send",
      sessionId,
      text,
      sentAt: Date.now(),
      from: entry.meta.id,
      fromDevice: this.toPublicDevice(entry.meta),
    });
    if (!delivered) {
      await this.app.redis.del(this.app.transferSessionStore.getKey(sessionId));
      this.sendJson(entry.ws, {
        type: "transfer:peer_offline",
        sessionId,
        to: msg.to,
        message: "对方设备已离线或连接已断开，请让对方刷新页面后重试",
      });
      return;
    }

    const { recordSaved, recordError } = await this.persistSessionRecord(createRes.session);
    this.sendJson(entry.ws, {
      type: "text:ack",
      sessionId,
      recordSaved,
      recordError,
    });
  }

  async handleTransferRequest(entry, msg) {
    if (typeof msg.to !== "string" || !msg.to || !Array.isArray(msg.filesMeta) || msg.filesMeta.length === 0) {
      this.sendJson(entry.ws, { type: "error", sessionId: msg.sessionId, message: "缺少接收设备或文件清单" });
      return;
    }
    const maxCount =
      (this.app.transferSessionStore && this.app.transferSessionStore.maxFileCount) || MAX_TRANSFER_FILE_COUNT;
    if (msg.filesMeta.length > maxCount) {
      this.sendJson(entry.ws, {
        type: "transfer:error",
        sessionId: msg.sessionId,
        message: `单次最多传输 ${maxCount} 个文件，当前提交了 ${msg.filesMeta.length} 个文件，请分批或压缩后发送`,
      });
      return;
    }

    const targetPresence = await this.getPeerPresence(msg.to);
    if (!targetPresence) {
      this.sendJson(entry.ws, {
        type: "transfer:peer_offline",
        sessionId: msg.sessionId,
        to: msg.to,
        message: "对方设备已离线或连接已断开，请让对方刷新页面后重试",
      });
      return;
    }

    let createRes;
    try {
      createRes = await this.app.transferSessionStore.create({
        sessionId: msg.sessionId,
        senderDeviceId: entry.meta.id,
        senderNickname: entry.meta.nickname,
        senderIp: entry.meta.ip,
        receiverDeviceId: targetPresence.id,
        receiverNickname: targetPresence.nickname,
        receiverIp: targetPresence.ip,
        roomId: entry.meta.room_id || null,
        roomCode: entry.meta.room_code || "",
        transferType: msg.transferType,
        transportMode: TRANSPORT_MODE.P2P_WEBRTC,
        filesMeta: msg.filesMeta,
        status: SESSION_STATUS.PENDING,
      });
    } catch (err) {
      this.sendJson(entry.ws, {
        type: "transfer:error",
        sessionId: msg.sessionId,
        message: err.message || "创建传输会话失败",
      });
      return;
    }

    if (createRes.conflict) {
      this.sendJson(entry.ws, {
        type: "transfer:error",
        sessionId: msg.sessionId,
        message: "传输会话 ID 冲突，请重新发送",
      });
      return;
    }
    if (!createRes.created) {
      // 幂等重复请求，保留原会话且不向对方重复弹接收框
      return;
    }

    const { session } = createRes;
    const delivered = await this.routeToDevice(session.receiverDeviceId, {
      type: "transfer:request",
      sessionId: session.sessionId,
      filesMeta: session.filesMeta,
      previews: Array.isArray(msg.previews) ? msg.previews.slice(0, 6) : [],
      transferType: session.transferType,
      totalBytes: session.totalBytes,
      from: entry.meta.id,
      fromDevice: this.toPublicDevice(entry.meta),
    });
    this.app.logger.info(
      `[SignalingHub] transfer:request ${entry.meta.id.slice(0, 8)} -> ${session.receiverDeviceId.slice(0, 8)} delivered=${delivered}`
    );

    if (!delivered) {
      await this.app.transferSessionStore.finalize(session.sessionId, {
        actorDeviceId: entry.meta.id,
        nextStatus: SESSION_STATUS.FAILED,
        errorMessage: "对方设备已离线",
      });
      this.sendJson(entry.ws, {
        type: "transfer:peer_offline",
        sessionId: session.sessionId,
        to: msg.to,
        message: "对方设备已离线或连接已断开，请让对方刷新页面后重试",
      });
    }
  }

  async handleTransferAccept(entry, msg) {
    const result = await this.app.transferSessionStore.accept(msg.sessionId, entry.meta.id);
    if (!result.ok) {
      if (result.terminal && result.session) {
        // 合法接收方在会话已进入终态（如已被发送方取消）后点接收：仅向当前连接返回既有终态，不重写历史、不启动 RTC
        const { session } = result;
        this.sendJson(entry.ws, {
          type: "transfer:result",
          sessionId: session.sessionId,
          status: session.status,
          transportMode: session.transportMode,
          deliveryMode: session.deliveryMode,
          avgSpeedBps: session.avgSpeedBps,
          errorMessage: session.errorMessage || "",
          recordSaved: Boolean(session.recordSaved),
          recordError: "",
        });
        return;
      }
      if (result.alreadyAccepted && result.session) {
        // 发送方可能先前离线错过了首次 accept 通知：保持已接受状态并向同一发送方幂等补发一次通知，不写新历史
        const { session } = result;
        const delivered = await this.routeToDevice(session.senderDeviceId, {
          type: "transfer:accept",
          sessionId: session.sessionId,
          from: entry.meta.id,
          fromDevice: this.toPublicDevice(entry.meta),
        });
        this.app.logger.info(
          `[SignalingHub] transfer:accept(re-notify) ${entry.meta.id.slice(0, 8)} -> ${session.senderDeviceId.slice(0, 8)} delivered=${delivered}`
        );
        return;
      }
      if (result.notFound) {
        // Redis 已过期但 MySQL 保留历史记录时，同样向合法参与方返回既有终态
        try {
          const ctx = this.app.createAnonymousContext();
          if (ctx.service && ctx.service.record && typeof ctx.service.record.getSessionResult === "function") {
            const hist = await ctx.service.record.getSessionResult(msg.sessionId, entry.meta.id);
            if (hist && TERMINAL_SESSION_STATUSES.has(hist.status)) {
              this.sendJson(entry.ws, {
                type: "transfer:result",
                sessionId: hist.session_id,
                status: hist.status,
                transportMode: hist.transport_mode,
                deliveryMode: hist.delivery_mode,
                avgSpeedBps: hist.avg_speed_bps,
                errorMessage: hist.error_message || "",
                recordSaved: Boolean(hist.record_saved),
                recordError: "",
              });
              return;
            }
          }
        } catch {
          // 无历史或无权访问则回退错误提示
        }
      }
      this.sendJson(entry.ws, { type: "error", sessionId: msg.sessionId, message: result.reason });
      return;
    }
    const { session } = result;
    const delivered = await this.routeToDevice(session.senderDeviceId, {
      type: "transfer:accept",
      sessionId: session.sessionId,
      from: entry.meta.id,
      fromDevice: this.toPublicDevice(entry.meta),
    });
    this.app.logger.info(
      `[SignalingHub] transfer:accept ${entry.meta.id.slice(0, 8)} -> ${session.senderDeviceId.slice(0, 8)} delivered=${delivered}`
    );
  }

  async handleSessionFinalize(entry, sessionId, options) {
    if (typeof sessionId !== "string" || !sessionId) return;

    const result = await this.app.transferSessionStore.finalize(sessionId, {
      actorDeviceId: entry.meta.id,
      nextStatus: options.nextStatus,
      transportMode: options.transportMode,
      avgSpeedBps: options.avgSpeedBps,
      deliveryMode: options.deliveryMode,
      errorMessage: options.errorMessage,
    });
    if (!result.ok) {
      this.sendJson(entry.ws, { type: "error", sessionId, message: result.reason });
      return;
    }

    const { session, alreadyFinalized } = result;
    if (
      !alreadyFinalized &&
      (session.status === SESSION_STATUS.CANCELLED || session.status === SESSION_STATUS.FAILED)
    ) {
      if (this.app.relayHub) {
        this.app.relayHub.destroySession(sessionId, new Error(session.errorMessage || "传输会话已终止"));
      }
    }

    let recordSaved = Boolean(session.recordSaved);
    let recordError = "";
    if (!alreadyFinalized || !recordSaved) {
      const persisted = await this.persistSessionRecord(session);
      recordSaved = persisted.recordSaved;
      recordError = persisted.recordError;
    }

    const peerId = entry.meta.id === session.senderDeviceId ? session.receiverDeviceId : session.senderDeviceId;
    if (options.notifyType && !alreadyFinalized) {
      await this.routeToDevice(peerId, {
        type: options.notifyType,
        sessionId: session.sessionId,
        from: entry.meta.id,
        fromDevice: this.toPublicDevice(entry.meta),
        reason: session.errorMessage || "",
      });
    }

    const resultPayload = {
      type: "transfer:result",
      sessionId: session.sessionId,
      status: session.status,
      transportMode: session.transportMode,
      deliveryMode: session.deliveryMode,
      avgSpeedBps: session.avgSpeedBps,
      errorMessage: session.errorMessage || "",
      recordSaved,
      recordError,
    };
    await this.routeToDevice(session.senderDeviceId, resultPayload);
    await this.routeToDevice(session.receiverDeviceId, resultPayload);
  }

  async persistSessionRecord(session) {
    const ctx = this.app.createAnonymousContext();
    if (!ctx.service || !ctx.service.record) {
      return { recordSaved: false, recordError: "记录服务不可用" };
    }
    try {
      await ctx.service.record.saveFromSession(session);
      await this.app.transferSessionStore.markRecordSaved(session.sessionId, true);
      return { recordSaved: true, recordError: "" };
    } catch (err) {
      this.app.logger.error(`[SignalingHub] 写入传输历史失败 session=${session.sessionId}`, err);
      return { recordSaved: false, recordError: err.message || "历史记录写入失败" };
    }
  }

  async handleSessionScopedSignal(entry, msg) {
    if (typeof msg.sessionId !== "string" || !msg.sessionId) {
      this.sendJson(entry.ws, { type: "error", message: "缺少 sessionId" });
      return;
    }
    const session = await this.app.transferSessionStore.get(msg.sessionId);
    if (!session) {
      this.sendJson(entry.ws, {
        type: "error",
        sessionId: msg.sessionId,
        message: "传输会话不存在或已过期",
      });
      return;
    }

    const expectedPeerId =
      entry.meta.id === session.senderDeviceId
        ? session.receiverDeviceId
        : entry.meta.id === session.receiverDeviceId
          ? session.senderDeviceId
          : null;
    if (!expectedPeerId || (msg.to && msg.to !== expectedPeerId)) {
      this.sendJson(entry.ws, {
        type: "error",
        sessionId: msg.sessionId,
        message: "无权向该传输会话发送信令",
      });
      return;
    }

    // 若会话已进入终态，发送方发起尾段断点核对时直接回传权威终态结果，避免误切中继
    if (TERMINAL_SESSION_STATUSES.has(session.status)) {
      if (msg.type === "transfer:resume_request") {
        this.sendJson(entry.ws, {
          type: "transfer:result",
          sessionId: session.sessionId,
          status: session.status,
          transportMode: session.transportMode,
          deliveryMode: session.deliveryMode,
          avgSpeedBps: session.avgSpeedBps,
          errorMessage: session.errorMessage || "",
          recordSaved: Boolean(session.recordSaved),
          recordError: "",
        });
      }
      return;
    }

    if (session.status !== SESSION_STATUS.ACCEPTED) {
      this.sendJson(entry.ws, {
        type: "error",
        sessionId: msg.sessionId,
        message: "传输会话未处于活跃接受状态",
      });
      return;
    }

    if (msg.type === "relay:ready" && entry.meta.id !== session.senderDeviceId) {
      this.sendJson(entry.ws, { type: "error", sessionId: msg.sessionId, message: "仅发送方可发起中继就绪通知" });
      return;
    }
    if (msg.type === "transfer:resume_request" && entry.meta.id !== session.senderDeviceId) {
      this.sendJson(entry.ws, { type: "error", sessionId: msg.sessionId, message: "仅发送方可发起断点续传协商" });
      return;
    }
    if (msg.type === "transfer:resume_ack" && entry.meta.id !== session.receiverDeviceId) {
      this.sendJson(entry.ws, { type: "error", sessionId: msg.sessionId, message: "仅接收方可确认断点位置" });
      return;
    }

    if (msg.type === "relay:ready") {
      await this.app.transferSessionStore.updateTransportMode(session.sessionId, TRANSPORT_MODE.RELAY_STREAM);
    } else {
      await this.app.transferSessionStore.touchActiveSession(entry.meta.id, session.sessionId);
    }

    const forwarded = {
      ...msg,
      to: expectedPeerId,
      from: entry.meta.id,
      fromDevice: this.toPublicDevice(entry.meta),
    };
    const delivered = await this.routeToDevice(expectedPeerId, forwarded);
    if (
      msg.type === "relay:request" ||
      msg.type === "relay:ready" ||
      msg.type === "transfer:resume_request" ||
      msg.type === "transfer:resume_ack"
    ) {
      this.app.logger.info(
        `[SignalingHub] ${msg.type} ${entry.meta.id.slice(0, 8)} -> ${expectedPeerId.slice(0, 8)} delivered=${delivered}`
      );
    }
  }

  async registerPresence(meta) {
    const redis = this.app.redis;
    const deviceKey = `${REDIS.DEVICE_PREFIX}${meta.id}`;
    const pipeline = redis.pipeline();
    pipeline.hset(deviceKey, {
      id: meta.id,
      nickname: meta.nickname,
      device_type: String(meta.device_type),
      os_name: meta.os_name,
      browser_name: meta.browser_name,
      ip: meta.ip,
      subnet_key: meta.subnet_key,
      room_code: meta.room_code,
      worker_id: meta.worker_id,
      online_at: String(meta.online_at),
    });
    pipeline.expire(deviceKey, REDIS.PRESENCE_TTL_SECONDS);
    pipeline.sadd(`${REDIS.SUBNET_PREFIX}${meta.subnet_key}`, meta.id);
    pipeline.sadd(REDIS.GLOBAL_SET, meta.id);
    if (meta.room_code) {
      pipeline.sadd(`${REDIS.ROOM_MEMBERS_PREFIX}${meta.room_code}`, meta.id);
    }
    await pipeline.exec();
  }

  async refreshPresenceTtl(meta) {
    const deviceKey = `${REDIS.DEVICE_PREFIX}${meta.id}`;
    const existed = await this.app.redis.expire(deviceKey, REDIS.PRESENCE_TTL_SECONDS);
    if (!existed) {
      await this.registerPresence(meta);
    }
  }

  async removePresence(meta) {
    const redis = this.app.redis;
    const pipeline = redis.pipeline();
    pipeline.del(`${REDIS.DEVICE_PREFIX}${meta.id}`);
    pipeline.srem(`${REDIS.SUBNET_PREFIX}${meta.subnet_key}`, meta.id);
    pipeline.srem(REDIS.GLOBAL_SET, meta.id);
    if (meta.room_code) {
      pipeline.srem(`${REDIS.ROOM_MEMBERS_PREFIX}${meta.room_code}`, meta.id);
    }
    await pipeline.exec();
  }

  async listOnlinePeers(scopeSubnetKey, roomCode) {
    const redis = this.app.redis;
    let setKey;
    if (roomCode) {
      setKey = `${REDIS.ROOM_MEMBERS_PREFIX}${roomCode}`;
    } else if (this.app.config.transfer.discoveryScope === "subnet") {
      setKey = `${REDIS.SUBNET_PREFIX}${scopeSubnetKey}`;
    } else {
      setKey = REDIS.GLOBAL_SET;
    }

    const memberIds = await redis.smembers(setKey);
    if (memberIds.length === 0) return [];

    const pipeline = redis.pipeline();
    for (const id of memberIds) {
      pipeline.hgetall(`${REDIS.DEVICE_PREFIX}${id}`);
    }
    const results = await pipeline.exec();

    const peers = [];
    const staleIds = [];
    for (let i = 0; i < memberIds.length; i += 1) {
      const [err, data] = results[i];
      if (err || !data || !data.id) {
        staleIds.push(memberIds[i]);
      } else {
        peers.push({
          id: data.id,
          nickname: data.nickname,
          device_type: Number(data.device_type),
          os_name: data.os_name,
          browser_name: data.browser_name,
          ip: data.ip,
          subnet_key: data.subnet_key,
          room_code: data.room_code,
          online_at: Number(data.online_at),
        });
      }
    }

    if (staleIds.length > 0) {
      await redis.srem(setKey, ...staleIds);
    }

    return peers.sort((a, b) => a.online_at - b.online_at);
  }

  async publishPeerRefresh(subnetKey, roomCode) {
    const envelope = {
      event: "peers:refresh",
      subnetKey,
      roomCode: roomCode || "",
    };
    await this.app.redis.publish(REDIS.BROADCAST_CHANNEL, JSON.stringify(envelope));
  }

  async handleBroadcastEnvelope(envelope) {
    if (envelope.event === "room:closed" && envelope.roomCode) {
      const affectedSubnets = new Set();
      for (const entry of this.clients.values()) {
        if (entry.meta.room_code === envelope.roomCode) {
          entry.meta.room_code = "";
          entry.meta.room_id = null;
          affectedSubnets.add(entry.meta.subnet_key);
          await this.registerPresence(entry.meta).catch(() => {});
          this.sendJson(entry.ws, {
            type: "room:closed",
            room_code: envelope.roomCode,
            reason: envelope.reason || "closed",
          });
        }
      }
      for (const subnetKey of affectedSubnets) {
        await this.publishPeerRefresh(subnetKey, "").catch(() => {});
      }
      return;
    }

    if (envelope.event !== "peers:refresh") return;
    const scope = this.app.config.transfer.discoveryScope;

    for (const [deviceId, entry] of this.clients.entries()) {
      const sameRoom = envelope.roomCode && entry.meta.room_code === envelope.roomCode;
      const inLobby =
        !entry.meta.room_code &&
        !envelope.roomCode &&
        (scope === "global" || entry.meta.subnet_key === envelope.subnetKey);

      if (sameRoom || inLobby) {
        this.listOnlinePeers(entry.meta.subnet_key, entry.meta.room_code)
          .then((peers) => {
            this.sendJson(entry.ws, {
              type: "peers:update",
              room_code: entry.meta.room_code,
              peers: peers.filter((item) => item.id !== deviceId),
            });
          })
          .catch((err) => this.app.logger.warn("[SignalingHub] 推送在线列表失败", err.message));
      }
    }
  }

  async routeToDevice(targetDeviceId, payload) {
    if (this.clients.has(targetDeviceId)) {
      this.deliverLocal(targetDeviceId, payload);
      return true;
    }
    const targetWorkerId = await this.app.redis.hget(`${REDIS.DEVICE_PREFIX}${targetDeviceId}`, "worker_id");
    if (!targetWorkerId) {
      return false;
    }
    const channel = `${REDIS.WORKER_CHANNEL_PREFIX}${targetWorkerId}`;
    await this.app.redis.publish(channel, JSON.stringify({ to: targetDeviceId, payload }));
    return true;
  }

  deliverLocal(deviceId, payload) {
    const entry = this.clients.get(deviceId);
    if (!entry) return false;
    this.sendJson(entry.ws, payload);
    return true;
  }

  toPublicDevice(meta) {
    return {
      id: meta.id,
      nickname: meta.nickname,
      device_type: meta.device_type,
      os_name: meta.os_name,
      browser_name: meta.browser_name,
      ip: meta.ip,
      subnet_key: meta.subnet_key,
      room_code: meta.room_code,
    };
  }

  sendJson(ws, payload) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  async close() {
    for (const entry of this.clients.values()) {
      await this.removePresence(entry.meta).catch(() => {});
      entry.ws.close(1001, "server_shutting_down");
    }
    this.clients.clear();
    if (this.subClient) {
      await this.subClient.quit().catch(() => {});
      this.subClient = null;
    }
    await new Promise((resolve) => this.wss.close(() => resolve()));
  }
}

module.exports = SignalingHub;
