"use strict";

const BaseException = require("./base");

class ValidationException extends BaseException {
  constructor(message = "参数校验失败", code = 422) {
    super(message, 422, code);
  }
}

module.exports = ValidationException;
