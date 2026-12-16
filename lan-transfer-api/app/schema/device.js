"use strict";

/**
 * @param {Egg.Application} app egg application
 */
module.exports = (app) => {
  const { CHAR, STRING, INTEGER, DATE } = app.Sequelize;
  return {
    id: { type: CHAR(36), primaryKey: true, allowNull: false, comment: "设备唯一标识 (UUID v4)" },
    nickname: { type: STRING(64), allowNull: false, comment: "设备显示昵称" },
    device_type: {
      type: INTEGER,
      allowNull: false,
      defaultValue: 10,
      validate: { isIn: [[10, 20, 30, 90]] },
      comment: "10=PC 20=手机 30=平板 90=未知",
    },
    os_name: { type: STRING(64), allowNull: false, defaultValue: "unknown", comment: "操作系统" },
    browser_name: { type: STRING(64), allowNull: false, defaultValue: "unknown", comment: "浏览器" },
    last_ip: { type: STRING(64), allowNull: false, comment: "最近上线内网 IP" },
    subnet_key: { type: STRING(64), allowNull: false, comment: "网段分组键 (如 192.168.1)" },
    last_seen_time: { type: DATE, allowNull: false, comment: "最近上线时间" },
    create_time: { type: DATE, allowNull: false },
    update_time: { type: DATE, allowNull: false },
  };
};
