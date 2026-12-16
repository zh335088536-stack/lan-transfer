"use strict";

const crypto = require("node:crypto");
const { Service } = require("egg");
const bcrypt = require("bcryptjs");
const dayjs = require("dayjs");
const { ForbiddenException, NotFoundException, ValidationException } = require("../exception");

class RoomService extends Service {
  generateSixDigitCode() {
    return String(crypto.randomInt(100000, 1000000));
  }

  async grantMembership(deviceId, safeRoom) {
    const { app } = this;
    const { REDIS } = app.enum.transfer;
    const ttlSeconds = Math.max(60, dayjs(safeRoom.expire_time).diff(dayjs(), "second"));
    const prevRaw = await app.redis.get(`${REDIS.DEVICE_ROOM_PREFIX}${deviceId}`);
    if (prevRaw) {
      try {
        const prev = JSON.parse(prevRaw);
        if (prev && prev.code && prev.code !== safeRoom.code) {
          await app.redis.srem(`${REDIS.ROOM_ALLOWED_PREFIX}${prev.code}`, deviceId);
        }
      } catch {
        // 忽略损坏的旧缓存
      }
    }

    const pipeline = app.redis.pipeline();
    pipeline.set(`${REDIS.DEVICE_ROOM_PREFIX}${deviceId}`, JSON.stringify(safeRoom), "EX", ttlSeconds);
    pipeline.sadd(`${REDIS.ROOM_ALLOWED_PREFIX}${safeRoom.code}`, deviceId);
    pipeline.expire(`${REDIS.ROOM_ALLOWED_PREFIX}${safeRoom.code}`, ttlSeconds);
    await pipeline.exec();
  }

  async revokeMembership(deviceId, roomCode = "") {
    const { app } = this;
    const { REDIS } = app.enum.transfer;
    let targetCode = roomCode;
    if (!targetCode) {
      const raw = await app.redis.get(`${REDIS.DEVICE_ROOM_PREFIX}${deviceId}`);
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          targetCode = parsed && parsed.code ? parsed.code : "";
        } catch {
          targetCode = "";
        }
      }
    }
    const pipeline = app.redis.pipeline();
    pipeline.del(`${REDIS.DEVICE_ROOM_PREFIX}${deviceId}`);
    if (targetCode) {
      pipeline.srem(`${REDIS.ROOM_ALLOWED_PREFIX}${targetCode}`, deviceId);
      pipeline.srem(`${REDIS.ROOM_MEMBERS_PREFIX}${targetCode}`, deviceId);
    }
    await pipeline.exec();
    return targetCode;
  }

  async revokeRoomAllMembers(code, reason = "closed") {
    const { app } = this;
    const { REDIS } = app.enum.transfer;
    const allowedKey = `${REDIS.ROOM_ALLOWED_PREFIX}${code}`;
    const onlineKey = `${REDIS.ROOM_MEMBERS_PREFIX}${code}`;
    const [allowedIds, onlineIds] = await Promise.all([app.redis.smembers(allowedKey), app.redis.smembers(onlineKey)]);
    const allMemberIds = Array.from(new Set([...allowedIds, ...onlineIds]));

    const pipeline = app.redis.pipeline();
    pipeline.del(allowedKey);
    pipeline.del(onlineKey);
    for (const memberId of allMemberIds) {
      pipeline.del(`${REDIS.DEVICE_ROOM_PREFIX}${memberId}`);
    }
    await pipeline.exec();

    await app.redis.publish(
      REDIS.BROADCAST_CHANNEL,
      JSON.stringify({
        event: "room:closed",
        roomCode: code,
        reason,
      })
    );
  }

  async getAuthorizedRoom(deviceId, expectedCode = "") {
    const { ctx, app } = this;
    const { REDIS, ROOM_STATUS } = app.enum.transfer;
    const raw = await app.redis.get(`${REDIS.DEVICE_ROOM_PREFIX}${deviceId}`);
    if (!raw) return null;

    let cached;
    try {
      cached = JSON.parse(raw);
    } catch {
      await app.redis.del(`${REDIS.DEVICE_ROOM_PREFIX}${deviceId}`);
      return null;
    }
    if (!cached || !cached.code) return null;
    if (expectedCode && cached.code !== expectedCode) {
      return null;
    }

    const isAllowed = await app.redis.sismember(`${REDIS.ROOM_ALLOWED_PREFIX}${cached.code}`, deviceId);
    if (!isAllowed) {
      await app.redis.del(`${REDIS.DEVICE_ROOM_PREFIX}${deviceId}`);
      return null;
    }

    const room = await ctx.model.Room.findOne({ where: { code: cached.code } });
    if (!room || room.status !== ROOM_STATUS.ACTIVE) {
      await this.revokeRoomAllMembers(cached.code, "closed");
      return null;
    }
    if (dayjs().isAfter(dayjs(room.expire_time))) {
      await room.update({ status: ROOM_STATUS.EXPIRED });
      await this.revokeRoomAllMembers(cached.code, "expired");
      return null;
    }

    return this.toSafeRoom(room);
  }

  async create({ creatorDeviceId, room_name: roomName, pin, ttl_hours: ttlHours }) {
    const { ctx, app } = this;
    const { ROOM_STATUS } = app.enum.transfer;
    const hours = ttlHours || 24;
    const expireTime = dayjs().add(hours, "hour").format("YYYY-MM-DD HH:mm:ss");
    const pinHash = pin ? await bcrypt.hash(pin, 10) : null;

    // 依赖数据库唯一索引防止 6 位房间码碰撞，最多重试 5 次
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const code = this.generateSixDigitCode();
      try {
        const room = await ctx.model.Room.create({
          code,
          creator_device_id: creatorDeviceId,
          room_name: roomName || `房间 ${code}`,
          pin_hash: pinHash,
          status: ROOM_STATUS.ACTIVE,
          expire_time: expireTime,
        });
        const safeRoom = this.toSafeRoom(room);
        await this.grantMembership(creatorDeviceId, safeRoom);
        return safeRoom;
      } catch (err) {
        if (err.name !== "SequelizeUniqueConstraintError" || attempt === 4) {
          throw err;
        }
      }
    }
    throw new ValidationException("生成房间号失败，请重试");
  }

  async join({ deviceId, code, pin }) {
    const { ctx, app } = this;
    const { ROOM_STATUS } = app.enum.transfer;
    const normalized = code.trim().toUpperCase();
    const room = await ctx.model.Room.findOne({ where: { code: normalized } });
    if (!room) {
      throw new NotFoundException("房间号不存在");
    }
    if (room.status !== ROOM_STATUS.ACTIVE) {
      throw new ValidationException("该房间已关闭或已过期");
    }
    if (dayjs().isAfter(dayjs(room.expire_time))) {
      await room.update({ status: ROOM_STATUS.EXPIRED });
      await this.revokeRoomAllMembers(room.code, "expired");
      throw new ValidationException("该房间已过期");
    }
    if (room.pin_hash) {
      if (!pin) {
        throw new ValidationException("该房间需要输入访问口令");
      }
      const matched = await bcrypt.compare(pin, room.pin_hash);
      if (!matched) {
        throw new ValidationException("房间访问口令错误");
      }
    }
    const safeRoom = this.toSafeRoom(room);
    await this.grantMembership(deviceId, safeRoom);
    return safeRoom;
  }

  async leave({ deviceId }) {
    const prevCode = await this.revokeMembership(deviceId);
    return { left_room_code: prevCode };
  }

  async close({ code, deviceId }) {
    const { ctx, app } = this;
    const { ROOM_STATUS } = app.enum.transfer;
    const normalized = code.trim().toUpperCase();
    const room = await ctx.model.Room.findOne({ where: { code: normalized } });
    if (!room) {
      throw new NotFoundException("房间号不存在");
    }
    if (room.creator_device_id !== deviceId) {
      throw new ForbiddenException("仅房间创建设备可关闭该房间");
    }
    await room.update({ status: ROOM_STATUS.CLOSED });
    await this.revokeRoomAllMembers(room.code, "closed");
    return this.toSafeRoom(room);
  }

  toSafeRoom(room) {
    const plain = room.toJSON();
    return {
      id: plain.id,
      code: plain.code,
      creator_device_id: plain.creator_device_id,
      room_name: plain.room_name,
      has_pin: Boolean(plain.pin_hash),
      status: plain.status,
      expire_time: plain.expire_time,
      create_time: plain.create_time,
    };
  }
}

module.exports = RoomService;
