"use strict";

const BaseException = require("./base");

class UnauthorizedException extends BaseException {
  constructor(message = "未认证的设备身份", code = 401) {
    super(message, 401, code);
  }
}

module.exports = UnauthorizedException;
