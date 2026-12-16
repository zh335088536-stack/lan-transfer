"use strict";

class BaseException extends Error {
  constructor(message = "服务器异常", httpCode = 500, code = 500) {
    super(message);
    this.name = this.constructor.name;
    this.httpCode = httpCode;
    this.code = code;
  }
}

module.exports = BaseException;
