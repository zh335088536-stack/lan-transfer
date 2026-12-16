"use strict";

const { Controller } = require("egg");

class HealthController extends Controller {
  async check() {
    const { ctx, app } = this;
    ctx.success("ok", {
      service: "lan-transfer-api",
      relay_active_streams: app.relayHub ? app.relayHub.getActiveCount() : 0,
      ws_local_clients: app.signalingHub ? app.signalingHub.clients.size : 0,
      timestamp: Date.now(),
    });
  }
}

module.exports = HealthController;
