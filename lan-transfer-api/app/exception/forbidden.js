"use strict";

const BaseException = require("./base");

class ForbiddenException extends BaseException {
  constructor(message = "无权执行该操作", code = 403) {
    super(message, 403, code);
  }
}

module.exports = ForbiddenException;
