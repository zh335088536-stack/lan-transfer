"use strict";

const { Controller } = require("egg");

class RoomController extends Controller {
  async create() {
    const { ctx, app } = this;
    const deviceId = app.utils.deviceAuth.requireAuthenticatedDeviceId(ctx);
    ctx.validate(
      {
        room_name: { type: "string", required: false, allowEmpty: true, max: 64 },
        pin: { type: "string", required: false, allowEmpty: true, min: 4, max: 16 },
        ttl_hours: { type: "int", required: false, min: 1, max: 168 },
      },
      ctx.request.body
    );
    const room = await ctx.service.room.create({
      creatorDeviceId: deviceId,
      room_name: ctx.request.body.room_name,
      pin: ctx.request.body.pin,
      ttl_hours: ctx.request.body.ttl_hours,
    });
    ctx.success("房间创建成功", room);
  }

  async join() {
    const { ctx, app } = this;
    const deviceId = app.utils.deviceAuth.requireAuthenticatedDeviceId(ctx);
    ctx.validate(
      {
        code: { type: "string", required: true, min: 4, max: 16 },
        pin: { type: "string", required: false, allowEmpty: true, max: 16 },
      },
      ctx.request.body
    );
    const room = await ctx.service.room.join({
      deviceId,
      code: ctx.request.body.code,
      pin: ctx.request.body.pin,
    });
    ctx.success("加入房间成功", room);
  }

  async leave() {
    const { ctx, app } = this;
    const deviceId = app.utils.deviceAuth.requireAuthenticatedDeviceId(ctx);
    const result = await ctx.service.room.leave({ deviceId });
    ctx.success("已退出房间", result);
  }

  async close() {
    const { ctx, app } = this;
    const deviceId = app.utils.deviceAuth.requireAuthenticatedDeviceId(ctx);
    ctx.validate(
      {
        code: { type: "string", required: true, min: 4, max: 16 },
      },
      ctx.request.body
    );
    const room = await ctx.service.room.close({
      code: ctx.request.body.code,
      deviceId,
    });
    ctx.success("房间已关闭", room);
  }
}

module.exports = RoomController;
