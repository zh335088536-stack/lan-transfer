"use strict";

const removeEmptyQueryValues = (querystring) =>
  querystring
    .split("&")
    .filter((item) => {
      const separatorIndex = item.indexOf("=");
      return separatorIndex >= 0 && item.slice(separatorIndex + 1) !== "";
    })
    .join("&");

module.exports = () => {
  /**
   * @param {Egg.Context} ctx egg context
   * @param {Function} next next middleware
   */
  return async function normalizeParams(ctx, next) {
    const normalize = (obj) => {
      if (obj === null || typeof obj !== "object") {
        if (obj === "" || obj === undefined || (typeof obj === "number" && Number.isNaN(obj))) {
          return null;
        }
        return obj;
      }
      if (Array.isArray(obj)) {
        return obj.map((item) => normalize(item));
      }
      const result = {};
      for (const key of Object.keys(obj)) {
        result[key] = normalize(obj[key]);
      }
      return result;
    };

    if (ctx.request.querystring) {
      ctx.request.querystring = removeEmptyQueryValues(ctx.request.querystring);
    }
    if (ctx.request.body && typeof ctx.request.body === "object" && Object.keys(ctx.request.body).length > 0) {
      ctx.request.body = normalize(ctx.request.body);
    }
    if (ctx.params && Object.keys(ctx.params).length > 0) {
      ctx.params = normalize(ctx.params);
    }

    await next();
  };
};
