"use strict";

const BaseException = require("../exception/base");

const ERROR_MAP = {
  UnprocessableEntityError: { httpCode: 422, code: 422, message: "参数校验失败" },
  SequelizeUniqueConstraintError: { httpCode: 422, code: 422, message: "数据已存在" },
  SequelizeValidationError: { httpCode: 422, code: 422, message: "数据校验失败" },
};

function collectErrorMessages(error, fallback) {
  if (Array.isArray(error.errors) && error.errors.length > 0) {
    const joined = error.errors
      .map((item) => item.message)
      .filter(Boolean)
      .join("; ");
    return joined || fallback;
  }
  return fallback;
}

/**
 * @param {object} options middleware options
 * @param {Egg.Application} app egg application
 */
module.exports = () => {
  /**
   * @param {Egg.Context} ctx egg context
   * @param {Function} next next middleware
   */
  return async function errorHandler(ctx, next) {
    try {
      await next();
    } catch (error) {
      let httpCode = 500;
      let code = 500;
      let message = "服务器内部错误";

      if (error instanceof BaseException) {
        httpCode = error.httpCode;
        code = error.code;
        message = error.message;
      } else if (ERROR_MAP[error.name]) {
        const errorConfig = ERROR_MAP[error.name];
        httpCode = errorConfig.httpCode;
        code = errorConfig.code;
        message = collectErrorMessages(error, errorConfig.message);
      } else if (error.status && error.status < 500) {
        httpCode = error.status;
        code = error.status;
        message = error.message;
      } else {
        ctx.app.emit("error", error, ctx);
      }

      ctx.status = httpCode;
      ctx.body = { code, message };
    }
  };
};
