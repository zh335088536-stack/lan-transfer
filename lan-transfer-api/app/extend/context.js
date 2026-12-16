"use strict";

module.exports = {
  /**
   * 统一成功响应
   * @param {string} message 返回消息
   * @param {*} data 返回数据
   */
  success(message, data) {
    this.body = {
      code: 200,
      message: message === undefined ? "success" : message,
      data,
    };
  },
};
