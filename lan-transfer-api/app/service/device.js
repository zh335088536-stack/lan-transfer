"use strict";

const crypto = require("node:crypto");
const { Service } = require("egg");
const dayjs = require("dayjs");

class DeviceService extends Service {
  /**
   * 首次访问由服务端分配随机设备 ID，已有有效签名 Cookie 则复用并刷新信息
   */
  async register({ authenticatedDeviceId, nickname }) {
    const { ctx, app } = this;
    const ip = app.utils.transferPath.extractClientIp(ctx.headers, ctx.ip);
    const subnetKey = app.utils.transferPath.extractSubnetKey(ip);
    const uaInfo = app.utils.transferPath.parseUserAgent(ctx.headers["user-agent"] || "");
    const now = dayjs().format("YYYY-MM-DD HH:mm:ss");
    const cleanNick = typeof nickname === "string" && nickname.trim() ? nickname.trim().slice(0, 64) : "";

    const deviceId = authenticatedDeviceId || crypto.randomUUID();
    const existing = await ctx.model.Device.findByPk(deviceId);
    if (existing) {
      const nextNickname = cleanNick || existing.nickname;
      await existing.update({
        nickname: nextNickname,
        device_type: uaInfo.device_type,
        os_name: uaInfo.os_name,
        browser_name: uaInfo.browser_name,
        last_ip: ip,
        subnet_key: subnetKey,
        last_seen_time: now,
      });
      return existing.toJSON();
    }

    const defaultNick = `${uaInfo.os_name}-${uaInfo.browser_name}-${deviceId.slice(0, 4).toUpperCase()}`;
    const created = await ctx.model.Device.create({
      id: deviceId,
      nickname: cleanNick || defaultNick,
      device_type: uaInfo.device_type,
      os_name: uaInfo.os_name,
      browser_name: uaInfo.browser_name,
      last_ip: ip,
      subnet_key: subnetKey,
      last_seen_time: now,
    });
    return created.toJSON();
  }

  async updateNickname(deviceId, nickname) {
    const { ctx } = this;
    const cleaned = nickname.trim().slice(0, 64);
    const device = await ctx.model.Device.findByPk(deviceId);
    if (!device) {
      return await this.register({ authenticatedDeviceId: deviceId, nickname: cleaned });
    }
    await device.update({
      nickname: cleaned,
      last_seen_time: dayjs().format("YYYY-MM-DD HH:mm:ss"),
    });
    return device.toJSON();
  }

  getClientConfig() {
    const { transfer } = this.app.config;
    return {
      discovery_scope: transfer.discoveryScope,
      ice_servers: transfer.iceServers,
      relay_enabled: transfer.relayEnabled,
      default_channel: transfer.defaultChannel,
    };
  }
}

module.exports = DeviceService;
