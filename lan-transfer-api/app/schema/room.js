"use strict";

/**
 * @param {Egg.Application} app egg application
 */
module.exports = (app) => {
  const { CHAR, UUIDV4, STRING, INTEGER, DATE } = app.Sequelize;
  return {
    id: { type: CHAR(36), primaryKey: true, defaultValue: UUIDV4, comment: "房间 ID" },
    code: { type: STRING(16), allowNull: false, comment: "6位房间配对码" },
    creator_device_id: { type: CHAR(36), allowNull: false, comment: "创建设备 ID" },
    room_name: { type: STRING(64), allowNull: true, comment: "房间名称" },
    pin_hash: { type: STRING(128), allowNull: true, comment: "可选访问口令哈希" },
    status: {
      type: INTEGER,
      allowNull: false,
      defaultValue: 10,
      validate: { isIn: [[10, 20, 30]] },
      comment: "10=活跃 20=已关闭 30=已过期",
    },
    expire_time: { type: DATE, allowNull: false, comment: "过期时间" },
    create_time: { type: DATE, allowNull: false },
    update_time: { type: DATE, allowNull: false },
  };
};
