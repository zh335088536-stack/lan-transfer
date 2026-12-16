"use strict";

const { Controller } = require("egg");

class RecordController extends Controller {
  async save() {
    const { ctx, app } = this;
    const deviceId = app.utils.deviceAuth.requireAuthenticatedDeviceId(ctx);
    ctx.validate(
      {
        session_id: { type: "string", required: true, min: 8, max: 64 },
      },
      ctx.request.body
    );
    const saved = await ctx.service.record.retrySaveBySessionId(ctx.request.body.session_id, deviceId);
    ctx.success("保存成功", saved);
  }

  async sessionResult() {
    const { ctx, app } = this;
    const deviceId = app.utils.deviceAuth.requireAuthenticatedDeviceId(ctx);
    ctx.validate(
      {
        session_id: { type: "string", required: true, min: 8, max: 64 },
      },
      ctx.params
    );
    const result = await ctx.service.record.getSessionResult(ctx.params.session_id, deviceId);
    ctx.success("查询成功", result);
  }

  async list() {
    const { ctx, app } = this;
    const deviceId = app.utils.deviceAuth.requireAuthenticatedDeviceId(ctx);
    ctx.validate(
      {
        page: { type: "int", required: false, min: 1 },
        page_size: { type: "int", required: false, min: 1, max: 100 },
      },
      ctx.query
    );
    const result = await ctx.service.record.listByDevice({
      device_id: deviceId,
      page: ctx.query.page ? Number(ctx.query.page) : 1,
      page_size: ctx.query.page_size ? Number(ctx.query.page_size) : 20,
    });
    ctx.success("查询成功", result);
  }
}

module.exports = RecordController;
