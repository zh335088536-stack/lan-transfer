"use strict";

const { PassThrough } = require("node:stream");

/**
 * 零落盘内存流式中继管理器
 * 当跨 VLAN 防火墙阻断 WebRTC UDP 时，在内存中用 PassThrough 管道直连发送端上行流与接收端下行流。
 */
class RelayHub {
  constructor(options = {}) {
    this.maxStreams = options.maxStreams || 20;
    this.pairTimeoutMs = options.pairTimeoutMs || 60000;
    this.highWaterMark = options.highWaterMark || 2 * 1024 * 1024;
    this.channels = new Map();
  }

  getActiveCount() {
    return this.channels.size;
  }

  createEntry(key) {
    if (this.channels.size >= this.maxStreams) {
      const error = new Error("中继并发通道已满，请稍后重试");
      error.status = 503;
      throw error;
    }
    const stream = new PassThrough({ highWaterMark: this.highWaterMark });
    let resolveMeta;
    let rejectMeta;
    const metaPromise = new Promise((resolve, reject) => {
      resolveMeta = resolve;
      rejectMeta = reject;
    });

    const entry = {
      key,
      stream,
      senderAttached: false,
      receiverAttached: false,
      meta: null,
      resolveMeta,
      rejectMeta,
      metaPromise,
      timer: null,
    };

    entry.timer = setTimeout(() => {
      if (!entry.senderAttached || !entry.receiverAttached) {
        const timeoutErr = new Error("中继配对等待超时");
        timeoutErr.status = 408;
        this.destroyEntry(key, timeoutErr);
      }
    }, this.pairTimeoutMs);

    const cleanup = () => this.releaseEntry(key);
    stream.once("close", cleanup);
    stream.once("end", cleanup);
    stream.once("error", () => this.releaseEntry(key));

    this.channels.set(key, entry);
    return entry;
  }

  attachSender(key, meta) {
    let entry = this.channels.get(key);
    if (!entry) {
      entry = this.createEntry(key);
    }
    if (entry.senderAttached) {
      const error = new Error("该传输分片已存在发送流");
      error.status = 409;
      throw error;
    }
    entry.senderAttached = true;
    entry.meta = meta;
    entry.resolveMeta(meta);
    if (entry.receiverAttached && entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    return entry.stream;
  }

  async attachReceiver(key) {
    let entry = this.channels.get(key);
    if (!entry) {
      entry = this.createEntry(key);
    }
    if (entry.receiverAttached) {
      const error = new Error("该传输分片已存在接收流");
      error.status = 409;
      throw error;
    }
    entry.receiverAttached = true;
    if (entry.senderAttached && entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    const meta = await entry.metaPromise;
    return { stream: entry.stream, meta };
  }

  destroyEntry(key, error) {
    const entry = this.channels.get(key);
    if (!entry) return;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    this.channels.delete(key);
    if (!entry.meta) {
      entry.rejectMeta(error);
    }
    entry.stream.destroy(error);
  }

  releaseEntry(key) {
    const entry = this.channels.get(key);
    if (!entry) return;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    this.channels.delete(key);
  }

  destroySession(sessionId, error) {
    const prefix = `${sessionId}:`;
    for (const key of Array.from(this.channels.keys())) {
      if (key.startsWith(prefix)) {
        this.destroyEntry(key, error);
      }
    }
  }

  closeAll() {
    const shutdownErr = new Error("服务正在关闭，中继连接终止");
    for (const key of Array.from(this.channels.keys())) {
      this.destroyEntry(key, shutdownErr);
    }
  }
}

module.exports = RelayHub;
