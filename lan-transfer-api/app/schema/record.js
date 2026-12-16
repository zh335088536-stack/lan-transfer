"use strict";

/**
 * @param {Egg.Application} app egg application
 */
module.exports = (app) => {
  const { CHAR, UUIDV4, STRING, INTEGER, BIGINT, JSON: JSON_TYPE, DATE } = app.Sequelize;
  return {
    id: { type: CHAR(36), primaryKey: true, defaultValue: UUIDV4, comment: "传输会话 ID (UUID v4)" },
    room_id: { type: CHAR(36), allowNull: true, comment: "关联房间 ID (可空)" },
    sender_device_id: { type: CHAR(36), allowNull: false, comment: "发送设备 ID" },
    sender_nickname: { type: STRING(64), allowNull: false, comment: "发送方昵称快照" },
    sender_ip: { type: STRING(64), allowNull: false, comment: "发送方 IP 快照" },
    receiver_device_id: { type: CHAR(36), allowNull: false, comment: "接收设备 ID" },
    receiver_nickname: { type: STRING(64), allowNull: false, comment: "接收方昵称快照" },
    receiver_ip: { type: STRING(64), allowNull: false, comment: "接收方 IP 快照" },
    transfer_type: {
      type: INTEGER,
      allowNull: false,
      defaultValue: 10,
      validate: { isIn: [[10, 20, 30, 40]] },
      comment: "10=文件 20=文件夹 30=图片视频 40=文本",
    },
    transport_mode: {
      type: INTEGER,
      allowNull: false,
      defaultValue: 10,
      validate: { isIn: [[10, 20]] },
      comment: "10=P2P直连 20=流式中继",
    },
    status: {
      type: INTEGER,
      allowNull: false,
      defaultValue: 10,
      validate: { isIn: [[10, 20, 30, 40, 50]] },
      comment: "10=传输中 20=已完成 30=失败 40=取消 50=拒绝",
    },
    file_count: { type: INTEGER, allowNull: false, defaultValue: 1, comment: "文件数量" },
    total_bytes: { type: BIGINT, allowNull: false, defaultValue: 0, comment: "总字节数" },
    avg_speed_bps: { type: BIGINT, allowNull: false, defaultValue: 0, comment: "平均传输速率 (B/s)" },
    file_list: { type: JSON_TYPE, allowNull: false, comment: "文件清单摘要" },
    error_message: { type: STRING(255), allowNull: true, comment: "失败说明" },
    create_time: { type: DATE, allowNull: false },
    update_time: { type: DATE, allowNull: false },
  };
};
