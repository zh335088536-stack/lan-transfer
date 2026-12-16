"use strict";

const { Controller } = require("egg");

class DeviceController extends Controller {
  async register() {
    const { ctx, app } = this;
    ctx.validate(
      {
        nickname: { type: "string", required: false, allowEmpty: true, max: 64 },
      },
      ctx.request.body
    );

    const existingDeviceId = app.utils.deviceAuth.getAuthenticatedDeviceId(ctx);
    const device = await ctx.service.device.register({
      authenticatedDeviceId: existingDeviceId,
      nickname: ctx.request.body.nickname,
    });
    app.utils.deviceAuth.issueDeviceCookie(ctx, device.id);
    ctx.success("设备注册成功", device);
  }

  async updateNickname() {
    const { ctx, app } = this;
    const deviceId = app.utils.deviceAuth.requireAuthenticatedDeviceId(ctx);
    ctx.validate(
      {
        nickname: { type: "string", required: true, min: 1, max: 64 },
      },
      ctx.request.body
    );
    const device = await ctx.service.device.updateNickname(deviceId, ctx.request.body.nickname);
    ctx.success("昵称更新成功", device);
  }

  async getConfig() {
    const { ctx } = this;
    ctx.success("查询成功", ctx.service.device.getClientConfig());
  }
}

module.exports = DeviceController;
