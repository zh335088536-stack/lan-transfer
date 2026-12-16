"use strict";

const SignalingHub = require("./app/lib/signaling_hub");
const RelayHub = require("./app/lib/relay_hub");
const TransferSessionStore = require("./app/lib/transfer_session_store");

class AppBootHook {
  /**
   * @param {Egg.Application} app egg application
   */
  constructor(app) {
    this.app = app;
  }

  async willReady() {
    this.app.relayHub = new RelayHub({
      maxStreams: this.app.config.transfer.relayMaxStreams,
    });
    this.app.transferSessionStore = new TransferSessionStore(this.app);
    this.app.signalingHub = new SignalingHub(this.app);
  }

  async serverDidReady() {
    if (this.app.config.env === "unittest") return;
    // 关闭 Node.js 默认 300 秒 requestTimeout，避免大文件流式中继在第 5 分钟被强制断开 (HTTP 400/ECONNRESET)
    this.app.server.requestTimeout = 0;
    this.app.server.timeout = 0;
    await this.app.signalingHub.attach(this.app.server);
  }

  async beforeClose() {
    if (this.app.relayHub) {
      this.app.relayHub.closeAll();
    }
    if (this.app.signalingHub) {
      await this.app.signalingHub.close();
    }
  }
}

module.exports = AppBootHook;
