"use strict";

const path = require("node:path");
const { required, integer, database, transferConfig } = require("./environment");

/**
 * @param {Egg.EggAppInfo} appInfo application information
 */
module.exports = (appInfo) => ({
  keys: required("TRANSFER_APP_KEYS"),
  cluster: { listen: { port: integer("TRANSFER_API_PORT", 1, 65535, 7001) } },
  proxy: true,
  middleware: ["errorHandler", "normalizeParamsHandler"],
  validate: { convert: true },
  security: { csrf: { enable: false } },
  bodyParser: {
    jsonLimit: "10mb",
    formLimit: "10mb",
    // 流式中继接口直接读取原始 ctx.req，不走 bodyParser 缓冲
    ignore: (ctx) => ctx.path.startsWith("/relay/"),
  },
  sequelize: database(),
  redis: {
    client: {
      host: required("TRANSFER_REDIS_HOST"),
      port: integer("TRANSFER_REDIS_PORT", 1, 65535, 6379),
      username: process.env.TRANSFER_REDIS_USER || undefined,
      password: required("TRANSFER_REDIS_PASSWORD", true),
      db: integer("TRANSFER_REDIS_DB", 0, 15, 0),
    },
  },
  transfer: transferConfig(),
  customLoader: {
    enum: { directory: "app/enum", inject: "app" },
    utils: { directory: "app/utils", inject: "app" },
  },
  logger: { dir: path.join(appInfo.baseDir, "logs") },
  dump: { ignore: new Set(["password", "keys", /secret/i, /pin/i]) },
});
