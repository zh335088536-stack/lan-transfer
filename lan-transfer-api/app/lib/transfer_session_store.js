"use strict";

const { MAX_TRANSFER_FILE_COUNT, REDIS, SESSION_STATUS, TRANSPORT_MODE } = require("../enum/transfer");
const { sanitizeFileName, sanitizeRelativePath } = require("../utils/transfer_path");
const { ForbiddenException, NotFoundException, ValidationException } = require("../exception");

const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

const ACCEPT_LUA = `
local raw = redis.call('GET', KEYS[1])
if not raw then return {'not_found', '传输会话不存在或已过期'} end
local session = cjson.decode(raw)
if session.receiverDeviceId ~= ARGV[1] then return {'err', '仅指定接收设备可确认接收'} end
local st = session.status
if st == 'completed' or st == 'failed' or st == 'cancelled' or st == 'rejected' then
  return {'terminal', raw}
end
if st == 'accepted' then
  return {'already_accepted', raw}
end
if st ~= 'pending' then
  return {'err', '该传输请求已处理'}
end
local now = tonumber(ARGV[2])
local ttl = tonumber(ARGV[3])
session.status = 'accepted'
session.acceptedAt = now
session.updatedAt = now
local encoded = cjson.encode(session)
redis.call('SET', KEYS[1], encoded, 'EX', ttl)
return {'ok', encoded}
`;

const FINALIZE_LUA = `
local raw = redis.call('GET', KEYS[1])
if not raw then return {'err', '传输会话不存在或已过期'} end
local session = cjson.decode(raw)
local actor = ARGV[1]
local nextStatus = ARGV[2]
local isSender = (session.senderDeviceId == actor)
local isReceiver = (session.receiverDeviceId == actor)
if not isSender and not isReceiver then
  return {'err', '无权操作该传输会话'}
end
local st = session.status
if st == 'completed' or st == 'failed' or st == 'cancelled' or st == 'rejected' then
  return {'already', raw}
end
if nextStatus == 'completed' then
  if not isReceiver then return {'err', '仅接收方可提交传输完成回执'} end
  if st ~= 'accepted' then return {'err', '传输会话未处于已接受状态，不能确认完成'} end
elseif nextStatus == 'rejected' then
  if not isReceiver or st ~= 'pending' then return {'err', '当前状态不允许拒收'} end
elseif nextStatus ~= 'failed' and nextStatus ~= 'cancelled' then
  return {'err', '非法的目标会话状态'}
end
local now = tonumber(ARGV[3])
local ttl = tonumber(ARGV[4])
session.status = nextStatus
if ARGV[5] ~= '' then session.transportMode = tonumber(ARGV[5]) end
if ARGV[6] ~= '' then session.avgSpeedBps = tonumber(ARGV[6]) end
if ARGV[7] ~= '' then session.deliveryMode = ARGV[7] end
if ARGV[8] ~= '' then session.errorMessage = ARGV[8] end
session.finishedAt = now
session.updatedAt = now
local encoded = cjson.encode(session)
redis.call('SET', KEYS[1], encoded, 'EX', ttl)
return {'ok', encoded}
`;

const UPDATE_TRANSPORT_MODE_LUA = `
local raw = redis.call('GET', KEYS[1])
if not raw then return nil end
local session = cjson.decode(raw)
local st = session.status
if st == 'completed' or st == 'failed' or st == 'cancelled' or st == 'rejected' then
  return raw
end
session.transportMode = tonumber(ARGV[1]) or session.transportMode
session.updatedAt = tonumber(ARGV[2])
local encoded = cjson.encode(session)
redis.call('SET', KEYS[1], encoded, 'EX', tonumber(ARGV[3]))
return encoded
`;

const MARK_RECORD_SAVED_LUA = `
local raw = redis.call('GET', KEYS[1])
if not raw then return nil end
local session = cjson.decode(raw)
session.recordSaved = (ARGV[1] == '1')
session.updatedAt = tonumber(ARGV[2])
local ttl = redis.call('TTL', KEYS[1])
if ttl < 60 then ttl = tonumber(ARGV[3]) end
local encoded = cjson.encode(session)
redis.call('SET', KEYS[1], encoded, 'EX', ttl)
return encoded
`;

const TOUCH_ACTIVE_LUA = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local session = cjson.decode(raw)
local actor = ARGV[1]
if session.senderDeviceId ~= actor and session.receiverDeviceId ~= actor then
  return 0
end
if session.status ~= 'accepted' then
  return 0
end
return redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2]))
`;

/**
 * 基于 Redis 的原子传输会话状态管理器：
 * - 创建使用 SET ... NX EX ... 防止同 ID 覆盖原参与方、清单与状态
 * - accept / finalize / updateTransportMode / markRecordSaved / touchActive 均用 Lua 脚本原子执行
 * - 强制校验单次传输文件数上限（默认 2,000），超限明确拒绝而非静默截断
 */
class TransferSessionStore {
  /**
   * @param {Egg.Application} app egg application
   * @param {{ ttlSeconds?: number, maxFileCount?: number }} [options] optional overrides for testing
   */
  constructor(app, options = {}) {
    this.app = app;
    this.ttlSeconds = options.ttlSeconds || REDIS.SESSION_TTL_SECONDS;
    this.maxFileCount = options.maxFileCount || MAX_TRANSFER_FILE_COUNT;
  }

  getKey(sessionId) {
    return `${REDIS.SESSION_PREFIX}${sessionId}`;
  }

  sanitizeFilesMeta(filesMeta) {
    if (!Array.isArray(filesMeta) || filesMeta.length === 0) {
      throw new ValidationException("文件清单不能为空");
    }
    if (filesMeta.length > this.maxFileCount) {
      throw new ValidationException(
        `单次最多传输 ${this.maxFileCount} 个文件，当前选择了 ${filesMeta.length} 个文件，请分批或压缩后发送`
      );
    }
    return filesMeta.map((item) => ({
      name: sanitizeFileName(item && item.name),
      relative_path: sanitizeRelativePath(item && item.relative_path),
      size: Math.max(0, Number(item && item.size) || 0),
      mime:
        item && typeof item.mime === "string" && item.mime.trim()
          ? item.mime.trim().slice(0, 128)
          : "application/octet-stream",
    }));
  }

  isSameRequest(existing, candidate) {
    return (
      existing.senderDeviceId === candidate.senderDeviceId &&
      existing.receiverDeviceId === candidate.receiverDeviceId &&
      existing.transferType === candidate.transferType &&
      existing.totalBytes === candidate.totalBytes &&
      Array.isArray(existing.filesMeta) &&
      existing.filesMeta.length === candidate.filesMeta.length
    );
  }

  /**
   * 原子创建传输会话（SET key value EX ttl NX）：
   * - 新建成功返回 { created: true, idempotent: false, conflict: false, session }
   * - 同参与方重复请求返回原会话 { created: false, idempotent: true, conflict: false, session }
   * - 不同参与方或内容碰撞返回 { created: false, idempotent: false, conflict: true, session }
   */
  async create(payload) {
    if (!payload || !SESSION_ID_RE.test(String(payload.sessionId || ""))) {
      throw new ValidationException("非法的 sessionId");
    }
    const filesMeta = this.sanitizeFilesMeta(payload.filesMeta);
    const totalBytes = filesMeta.reduce((sum, item) => sum + item.size, 0);
    const now = Date.now();
    const session = {
      sessionId: payload.sessionId,
      senderDeviceId: payload.senderDeviceId,
      senderNickname: payload.senderNickname,
      senderIp: payload.senderIp,
      receiverDeviceId: payload.receiverDeviceId,
      receiverNickname: payload.receiverNickname,
      receiverIp: payload.receiverIp,
      roomId: payload.roomId || null,
      roomCode: payload.roomCode || "",
      transferType: Number(payload.transferType) || 10,
      transportMode: Number(payload.transportMode) || TRANSPORT_MODE.P2P_WEBRTC,
      filesMeta,
      totalBytes,
      status: payload.status || SESSION_STATUS.PENDING,
      deliveryMode: payload.deliveryMode || null,
      avgSpeedBps: Number(payload.avgSpeedBps) || 0,
      errorMessage: payload.errorMessage || null,
      recordSaved: Boolean(payload.recordSaved),
      createdAt: now,
      updatedAt: now,
    };

    const setResult = await this.app.redis.set(
      this.getKey(session.sessionId),
      JSON.stringify(session),
      "EX",
      this.ttlSeconds,
      "NX"
    );
    if (setResult === "OK") {
      return { created: true, idempotent: false, conflict: false, session };
    }

    const existing = await this.get(session.sessionId);
    if (!existing) {
      // 极短窗口内刚过期，重试一次原子创建
      const retry = await this.app.redis.set(
        this.getKey(session.sessionId),
        JSON.stringify(session),
        "EX",
        this.ttlSeconds,
        "NX"
      );
      if (retry === "OK") {
        return { created: true, idempotent: false, conflict: false, session };
      }
      const afterRetry = await this.get(session.sessionId);
      if (afterRetry && this.isSameRequest(afterRetry, session)) {
        return { created: false, idempotent: true, conflict: false, session: afterRetry };
      }
      return { created: false, idempotent: false, conflict: true, session: afterRetry };
    }

    if (this.isSameRequest(existing, session)) {
      return { created: false, idempotent: true, conflict: false, session: existing };
    }
    return { created: false, idempotent: false, conflict: true, session: existing };
  }

  async get(sessionId) {
    if (!sessionId || !SESSION_ID_RE.test(String(sessionId))) {
      return null;
    }
    const raw = await this.app.redis.get(this.getKey(sessionId));
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  async touch(sessionId) {
    if (!sessionId || !SESSION_ID_RE.test(String(sessionId))) return 0;
    return await this.app.redis.expire(this.getKey(sessionId), this.ttlSeconds);
  }

  /**
   * 仅对指定设备参与且处于 accepted 状态的活跃会话续期（供 P2P 设备心跳低频调用）
   */
  async touchActiveSession(deviceId, sessionId) {
    if (!deviceId || !sessionId || !SESSION_ID_RE.test(String(sessionId))) {
      return false;
    }
    const res = await this.app.redis.eval(
      TOUCH_ACTIVE_LUA,
      1,
      this.getKey(sessionId),
      deviceId,
      String(this.ttlSeconds)
    );
    return Number(res) === 1;
  }

  async touchActiveSessions(deviceId, sessionIds) {
    if (!deviceId || !Array.isArray(sessionIds) || sessionIds.length === 0) {
      return 0;
    }
    const uniqueIds = Array.from(new Set(sessionIds)).slice(0, 50);
    let renewed = 0;
    for (const sessionId of uniqueIds) {
      if (await this.touchActiveSession(deviceId, sessionId)) {
        renewed += 1;
      }
    }
    return renewed;
  }

  async accept(sessionId, receiverDeviceId) {
    if (!sessionId || !SESSION_ID_RE.test(String(sessionId))) {
      return { ok: false, reason: "非法的 sessionId" };
    }
    const res = await this.app.redis.eval(
      ACCEPT_LUA,
      1,
      this.getKey(sessionId),
      receiverDeviceId,
      String(Date.now()),
      String(this.ttlSeconds)
    );
    if (!Array.isArray(res)) {
      return { ok: false, reason: "接受传输失败" };
    }
    if (res[0] === "ok") {
      return { ok: true, session: JSON.parse(res[1]) };
    }
    if (res[0] === "terminal") {
      return { ok: false, terminal: true, session: JSON.parse(res[1]) };
    }
    if (res[0] === "already_accepted") {
      return { ok: false, alreadyAccepted: true, session: JSON.parse(res[1]) };
    }
    if (res[0] === "not_found") {
      return { ok: false, notFound: true, reason: res[1] || "传输会话不存在或已过期" };
    }
    return { ok: false, reason: res[1] || "接受传输失败" };
  }

  async updateTransportMode(sessionId, transportMode) {
    if (!sessionId || !SESSION_ID_RE.test(String(sessionId))) return null;
    const raw = await this.app.redis.eval(
      UPDATE_TRANSPORT_MODE_LUA,
      1,
      this.getKey(sessionId),
      String(Number(transportMode) || TRANSPORT_MODE.P2P_WEBRTC),
      String(Date.now()),
      String(this.ttlSeconds)
    );
    return raw ? JSON.parse(raw) : null;
  }

  async markRecordSaved(sessionId, saved = true) {
    if (!sessionId || !SESSION_ID_RE.test(String(sessionId))) return null;
    const raw = await this.app.redis.eval(
      MARK_RECORD_SAVED_LUA,
      1,
      this.getKey(sessionId),
      saved ? "1" : "0",
      String(Date.now()),
      String(this.ttlSeconds)
    );
    return raw ? JSON.parse(raw) : null;
  }

  /**
   * 原子条件进入终态：
   * - 首个合法终态生效，后续并发/迟到操作返回服务端已有结果且不改写终态
   */
  async finalize(sessionId, { actorDeviceId, nextStatus, transportMode, avgSpeedBps, deliveryMode, errorMessage }) {
    if (!sessionId || !SESSION_ID_RE.test(String(sessionId))) {
      return { ok: false, reason: "非法的 sessionId" };
    }
    const res = await this.app.redis.eval(
      FINALIZE_LUA,
      1,
      this.getKey(sessionId),
      actorDeviceId,
      nextStatus,
      String(Date.now()),
      String(this.ttlSeconds),
      transportMode ? String(Number(transportMode)) : "",
      typeof avgSpeedBps === "number" && avgSpeedBps >= 0 ? String(Math.round(avgSpeedBps)) : "",
      deliveryMode ? String(deliveryMode) : "",
      errorMessage ? String(errorMessage).slice(0, 255) : ""
    );

    if (!Array.isArray(res)) {
      return { ok: false, reason: "会话终态更新失败" };
    }
    if (res[0] === "ok") {
      return { ok: true, alreadyFinalized: false, session: JSON.parse(res[1]) };
    }
    if (res[0] === "already") {
      return { ok: true, alreadyFinalized: true, session: JSON.parse(res[1]) };
    }
    return { ok: false, reason: res[1] || "会话终态更新失败" };
  }

  /**
   * 校验 HTTP 中继上传/下载权限与文件索引边界
   */
  async assertRelayParticipant(sessionId, fileIndex, deviceId, role) {
    const session = await this.get(sessionId);
    if (!session) {
      throw new NotFoundException("传输会话不存在或已过期");
    }
    if (session.status !== SESSION_STATUS.ACCEPTED) {
      throw new ForbiddenException("传输会话未确认接收或已结束，禁止访问中继通道");
    }
    if (role === "sender" && session.senderDeviceId !== deviceId) {
      throw new ForbiddenException("仅指定发送设备可上传该中继文件");
    }
    if (role === "receiver" && session.receiverDeviceId !== deviceId) {
      throw new ForbiddenException("仅指定接收设备可下载该中继文件");
    }
    if (!Number.isInteger(fileIndex) || fileIndex < 0 || fileIndex >= session.filesMeta.length) {
      throw new ValidationException("file_index 超出传输清单范围");
    }
    await this.touchActiveSession(deviceId, sessionId);
    return {
      session,
      fileMeta: session.filesMeta[fileIndex],
    };
  }
}

module.exports = TransferSessionStore;
