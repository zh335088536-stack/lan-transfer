"use strict";

const BaseException = require("./base");

class NotFoundException extends BaseException {
  constructor(message = "资源不存在", code = 404) {
    super(message, 404, code);
  }
}

module.exports = NotFoundException;
