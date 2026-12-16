"use strict";

const { pipeline } = require("node:stream/promises");
const { Controller } = require("egg");
const { TRANSPORT_MODE } = require("../enum/transfer");
const { ValidationException } = require("../exception");

const SESSION_TOUCH_INTERVAL_MS = 5 * 60 * 1000;

class RelayController extends Controller {
  ensureEnabled() {
    if (!this.app.config.transfer.relayEnabled) {
      throw new ValidationException("服务端未开启流式中继功能");
    }
  }

  parseRelayParams() {
    const { session_id: sessionId, file_index: rawFileIndex } = this.ctx.params;
    if (!sessionId || !/^[A-Za-z0-9_-]{8,64}$/.test(sessionId)) {
      throw new ValidationException("非法的 session_id");
    }
    if (!/^\d+$/.test(String(rawFileIndex))) {
      throw new ValidationException("非法的 file_index");
    }
    const rawAttempt = this.ctx.query.attempt === undefined ? "0" : String(this.ctx.query.attempt);
    if (!/^\d{1,6}$/.test(rawAttempt)) {
      throw new ValidationException("非法的 attempt");
    }
    const fileIndex = Number(rawFileIndex);
    const attempt = Number(rawAttempt);
    return {
      sessionId,
      fileIndex,
      attempt,
      key: `${sessionId}:${fileIndex}:${attempt}`,
    };
  }

  parseOffset(rawOffset, totalFileSize) {
    if (rawOffset === undefined || rawOffset === null || rawOffset === "") {
      return 0;
    }
    if (!/^\d+$/.test(String(rawOffset))) {
      throw new ValidationException("非法的续传偏移 offset");
    }
    const offset = Number(rawOffset);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > totalFileSize) {
      throw new ValidationException("续传偏移 offset 超出文件长度");
    }
    return offset;
  }

  startSessionKeepAlive(deviceId, sessionId) {
    const timer = setInterval(() => {
      this.app.transferSessionStore.touchActiveSession(deviceId, sessionId).catch(() => {});
    }, SESSION_TOUCH_INTERVAL_MS);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
    return () => clearInterval(timer);
  }

  async upload() {
    const { ctx, app } = this;
    this.ensureEnabled();
    const deviceId = app.utils.deviceAuth.requireAuthenticatedDeviceId(ctx);
    ctx.req.setTimeout(0);
    ctx.res.setTimeout(0);

    const { sessionId, fileIndex, key } = this.parseRelayParams();
    const { fileMeta } = await app.transferSessionStore.assertRelayParticipant(
      sessionId,
      fileIndex,
      deviceId,
      "sender"
    );

    const offset = this.parseOffset(ctx.get("x-file-offset") || ctx.query.offset, fileMeta.size);
    const expectedRemaining = fileMeta.size - offset;

    const rawDeclaredSize = ctx.get("x-file-size") || ctx.get("content-length");
    if (rawDeclaredSize && /^\d+$/.test(rawDeclaredSize) && Number(rawDeclaredSize) !== expectedRemaining) {
      throw new ValidationException("上传字节长度与文件清单或续传偏移不匹配");
    }

    await app.transferSessionStore.updateTransportMode(sessionId, TRANSPORT_MODE.RELAY_STREAM);
    app.logger.info(
      `[Relay] upload attached key=${key} file=${fileMeta.name} offset=${offset} remaining=${expectedRemaining}`
    );

    const passThrough = app.relayHub.attachSender(key, {
      fileName: fileMeta.name,
      fileSize: expectedRemaining,
      totalFileSize: fileMeta.size,
      offset,
      mimeType: fileMeta.mime || "application/octet-stream",
    });

    const stopKeepAlive = this.startSessionKeepAlive(deviceId, sessionId);
    try {
      await pipeline(ctx.req, passThrough);
      ctx.success("流式中继上传完成", { key, offset, remaining: expectedRemaining });
    } catch (err) {
      app.relayHub.destroyEntry(key, err);
      throw err;
    } finally {
      stopKeepAlive();
    }
  }

  async download() {
    const { ctx, app } = this;
    this.ensureEnabled();
    const deviceId = app.utils.deviceAuth.requireAuthenticatedDeviceId(ctx);
    ctx.req.setTimeout(0);
    ctx.res.setTimeout(0);

    const { sessionId, fileIndex, key } = this.parseRelayParams();
    const { fileMeta } = await app.transferSessionStore.assertRelayParticipant(
      sessionId,
      fileIndex,
      deviceId,
      "receiver"
    );
    const requestedOffset = this.parseOffset(ctx.query.offset, fileMeta.size);

    app.logger.info(`[Relay] download attached key=${key} offset=${requestedOffset}`);
    const { stream, meta } = await app.relayHub.attachReceiver(key);
    if (meta.offset !== requestedOffset) {
      const mismatchErr = new ValidationException("接收端与发送端的续传偏移不一致");
      app.relayHub.destroyEntry(key, mismatchErr);
      throw mismatchErr;
    }

    const encodedName = encodeURIComponent(meta.fileName);
    ctx.set("Content-Type", meta.mimeType || "application/octet-stream");
    ctx.set("Content-Disposition", `attachment; filename*=UTF-8''${encodedName}`);
    ctx.set("Cache-Control", "no-store");
    ctx.set("X-File-Offset", String(meta.offset));
    if (meta.fileSize !== null && meta.fileSize !== undefined) {
      ctx.set("Content-Length", String(meta.fileSize));
    }

    const stopKeepAlive = this.startSessionKeepAlive(deviceId, sessionId);
    const cleanup = () => stopKeepAlive();
    stream.once("end", cleanup);
    stream.once("close", cleanup);
    stream.once("error", cleanup);
    ctx.req.once("aborted", () => {
      stopKeepAlive();
      app.relayHub.destroyEntry(key, new Error("接收端中断连接"));
    });

    ctx.body = stream;
  }
}

module.exports = RelayController;
