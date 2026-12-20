"use strict";

const path = require("node:path");

if (process.env.NODE_ENV !== "test" && process.env.EGG_SERVER_ENV !== "unittest") {
  require("dotenv").config({ path: path.join(__dirname, "../.env") });
}

function required(name, allowEmpty = false) {
  const value = process.env[name];
  if (value === undefined || (!allowEmpty && value === "")) {
    throw new Error(`缺少配置 ${name}`);
  }
  return value;
}

function integer(name, min, max, defaultValue) {
  const raw = process.env[name];
  if ((raw === undefined || raw === "") && defaultValue !== undefined) {
    return defaultValue;
  }
  const value = required(name);
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
    throw new Error(`配置 ${name} 超出范围 (${min}-${max})`);
  }
  return Number(value);
}

function boolean(name, defaultValue) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") {
    return defaultValue;
  }
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new Error(`配置 ${name} 必须为布尔值`);
}

function jsonArray(name, defaultValue) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") {
    return defaultValue;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`配置 ${name} 不是合法 JSON: ${err.message}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`配置 ${name} 必须是 JSON 数组`);
  }
  return parsed;
}

function database() {
  return {
    dialect: "mysql",
    database: required("TRANSFER_DB_NAME"),
    username: required("TRANSFER_DB_USER"),
    password: required("TRANSFER_DB_PASSWORD", true),
    host: required("TRANSFER_DB_HOST"),
    port: integer("TRANSFER_DB_PORT", 1, 65535),
    timezone: "+08:00",
    dialectOptions: { dateStrings: true, typeCast: true },
    define: {
      freezeTableName: true,
      createdAt: "create_time",
      updatedAt: "update_time",
    },
    logging: false,
  };
}

function transferConfig() {
  const discoveryScope = process.env.TRANSFER_DISCOVERY_SCOPE || "global";
  if (discoveryScope !== "subnet" && discoveryScope !== "global") {
    throw new Error("配置 TRANSFER_DISCOVERY_SCOPE 仅支持 subnet 或 global");
  }
  const defaultChannel = process.env.TRANSFER_DEFAULT_CHANNEL || "auto";
  if (defaultChannel !== "auto" && defaultChannel !== "relay") {
    throw new Error("配置 TRANSFER_DEFAULT_CHANNEL 仅支持 auto 或 relay");
  }
  const relayEnabled = boolean("TRANSFER_RELAY_ENABLED", true);
  return {
    discoveryScope,
    iceServers: jsonArray("TRANSFER_ICE_SERVERS_JSON", []),
    relayEnabled,
    defaultChannel: relayEnabled ? defaultChannel : "auto",
    relayMaxStreams: integer("TRANSFER_RELAY_MAX_STREAMS", 1, 200, 20),
    recordRetentionDays: integer("TRANSFER_RECORD_RETENTION_DAYS", 1, 3650, 30),
  };
}

module.exports = {
  required,
  integer,
  boolean,
  jsonArray,
  database,
  transferConfig,
};
