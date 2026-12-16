"use strict";

const { Service } = require("egg");
const { ForbiddenException, NotFoundException, ValidationException } = require("../exception");

class RecordService extends Service {
  mapSessionStatusToRecordStatus(sessionStatus) {
    const { RECORD_STATUS, SESSION_STATUS } = this.app.enum.transfer;
    const map = {
      [SESSION_STATUS.PENDING]: RECORD_STATUS.TRANSFERRING,
      [SESSION_STATUS.ACCEPTED]: RECORD_STATUS.TRANSFERRING,
      [SESSION_STATUS.COMPLETED]: RECORD_STATUS.COMPLETED,
      [SESSION_STATUS.FAILED]: RECORD_STATUS.FAILED,
      [SESSION_STATUS.CANCELLED]: RECORD_STATUS.CANCELLED,
      [SESSION_STATUS.REJECTED]: RECORD_STATUS.REJECTED,
    };
    return map[sessionStatus] || RECORD_STATUS.FAILED;
  }

  assertExistingMatchesSession(existing, session, expectedRecordStatus) {
    if (
      existing.sender_device_id !== session.senderDeviceId ||
      existing.receiver_device_id !== session.receiverDeviceId
    ) {
      throw new ForbiddenException("历史记录收发双方归属与会话不一致");
    }
    const { RECORD_STATUS } = this.app.enum.transfer;
    const terminalRecordStatuses = new Set([
      RECORD_STATUS.COMPLETED,
      RECORD_STATUS.FAILED,
      RECORD_STATUS.CANCELLED,
      RECORD_STATUS.REJECTED,
    ]);
    if (terminalRecordStatuses.has(existing.status) && existing.status !== expectedRecordStatus) {
      throw new ValidationException("历史记录终态已确定，不能以不同状态覆写");
    }
  }

  /**
   * 按服务端已校验的传输会话幂等写入历史记录：
   * - 竞争写入命中唯一主键时核对收发双方与终态后幂等返回
   * - 已入库的终态不会被重复或迟到回执覆盖
   */
  async saveFromSession(session) {
    const { ctx, app } = this;
    const { RECORD_STATUS } = app.enum.transfer;
    const { sanitizeFileName, sanitizeRelativePath } = app.utils.transferPath;

    const recordStatus = this.mapSessionStatusToRecordStatus(session.status);
    const terminalRecordStatuses = new Set([
      RECORD_STATUS.COMPLETED,
      RECORD_STATUS.FAILED,
      RECORD_STATUS.CANCELLED,
      RECORD_STATUS.REJECTED,
    ]);

    const existing = await ctx.model.Record.findByPk(session.sessionId);
    if (existing) {
      this.assertExistingMatchesSession(existing, session, recordStatus);
      if (terminalRecordStatuses.has(existing.status)) {
        return existing.toJSON();
      }
      await existing.update({
        transport_mode: session.transportMode,
        status: recordStatus,
        avg_speed_bps: Math.max(0, Math.round(Number(session.avgSpeedBps) || 0)),
        error_message: session.errorMessage || null,
      });
      return existing.toJSON();
    }

    const cleanFiles = (session.filesMeta || []).slice(0, 200).map((item) => ({
      name: sanitizeFileName(item.name),
      relative_path: sanitizeRelativePath(item.relative_path),
      size: Math.max(0, Number(item.size) || 0),
      mime: typeof item.mime === "string" ? item.mime.slice(0, 128) : "application/octet-stream",
    }));

    try {
      const created = await ctx.model.Record.create({
        id: session.sessionId,
        room_id: session.roomId || null,
        sender_device_id: session.senderDeviceId,
        sender_nickname: session.senderNickname,
        sender_ip: session.senderIp || "127.0.0.1",
        receiver_device_id: session.receiverDeviceId,
        receiver_nickname: session.receiverNickname,
        receiver_ip: session.receiverIp || "127.0.0.1",
        transfer_type: session.transferType,
        transport_mode: session.transportMode,
        status: recordStatus,
        file_count: Math.max(1, (session.filesMeta || []).length),
        total_bytes: Math.max(0, Number(session.totalBytes) || 0),
        avg_speed_bps: Math.max(0, Math.round(Number(session.avgSpeedBps) || 0)),
        file_list: cleanFiles,
        error_message: session.errorMessage || null,
      });
      return created.toJSON();
    } catch (err) {
      if (err && err.name === "SequelizeUniqueConstraintError") {
        const collided = await ctx.model.Record.findByPk(session.sessionId);
        if (collided) {
          this.assertExistingMatchesSession(collided, session, recordStatus);
          return collided.toJSON();
        }
      }
      throw err;
    }
  }

  /**
   * 仅允许会话收发双方按 session_id 重试持久化已进入终态的服务端会话
   */
  async retrySaveBySessionId(sessionId, authDeviceId) {
    const { app } = this;
    const { TERMINAL_SESSION_STATUSES } = app.enum.transfer;
    const session = await app.transferSessionStore.get(sessionId);
    if (!session) {
      throw new NotFoundException("传输会话不存在或已过期");
    }
    if (session.senderDeviceId !== authDeviceId && session.receiverDeviceId !== authDeviceId) {
      throw new ForbiddenException("无权写入该传输会话的历史记录");
    }
    if (!TERMINAL_SESSION_STATUSES.has(session.status)) {
      throw new ValidationException("传输会话尚未确认结果，不能提前写入终态历史");
    }
    const saved = await this.saveFromSession(session);
    await app.transferSessionStore.markRecordSaved(sessionId, true);
    return saved;
  }

  /**
   * 供发送方刷新或短暂重连后查询指定会话的权威结果
   */
  async getSessionResult(sessionId, authDeviceId) {
    const { ctx, app } = this;
    const { RECORD_STATUS, SESSION_STATUS } = app.enum.transfer;
    const session = await app.transferSessionStore.get(sessionId);
    if (session) {
      if (session.senderDeviceId !== authDeviceId && session.receiverDeviceId !== authDeviceId) {
        throw new ForbiddenException("无权查询该传输会话");
      }
      return {
        session_id: session.sessionId,
        status: session.status,
        transport_mode: session.transportMode,
        delivery_mode: session.deliveryMode,
        avg_speed_bps: session.avgSpeedBps,
        error_message: session.errorMessage,
        record_saved: Boolean(session.recordSaved),
      };
    }

    const record = await ctx.model.Record.findByPk(sessionId);
    if (!record) {
      throw new NotFoundException("传输会话不存在或已过期");
    }
    if (record.sender_device_id !== authDeviceId && record.receiver_device_id !== authDeviceId) {
      throw new ForbiddenException("无权查询该传输记录");
    }
    const reverseStatusMap = {
      [RECORD_STATUS.TRANSFERRING]: SESSION_STATUS.ACCEPTED,
      [RECORD_STATUS.COMPLETED]: SESSION_STATUS.COMPLETED,
      [RECORD_STATUS.FAILED]: SESSION_STATUS.FAILED,
      [RECORD_STATUS.CANCELLED]: SESSION_STATUS.CANCELLED,
      [RECORD_STATUS.REJECTED]: SESSION_STATUS.REJECTED,
    };
    return {
      session_id: record.id,
      status: reverseStatusMap[record.status] || SESSION_STATUS.FAILED,
      transport_mode: record.transport_mode,
      delivery_mode: null,
      avg_speed_bps: record.avg_speed_bps,
      error_message: record.error_message,
      record_saved: true,
    };
  }

  async listByDevice({ device_id: deviceId, page = 1, page_size: pageSize = 20 }) {
    const { ctx, app } = this;
    const { Op } = app.Sequelize;
    const offset = (page - 1) * pageSize;

    const { count, rows } = await ctx.model.Record.findAndCountAll({
      where: {
        [Op.or]: [{ sender_device_id: deviceId }, { receiver_device_id: deviceId }],
      },
      order: [["create_time", "DESC"]],
      limit: pageSize,
      offset,
    });

    return {
      total: count,
      page,
      page_size: pageSize,
      list: rows.map((row) => row.toJSON()),
    };
  }
}

module.exports = RecordService;
