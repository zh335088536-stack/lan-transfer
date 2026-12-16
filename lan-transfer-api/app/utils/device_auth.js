"use strict";

const { URL } = require("node:url");
const { DEVICE_COOKIE_NAME } = require("../enum/transfer");
const { UnauthorizedException } = require("../exception");

const DEVICE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

function isValidDeviceId(value) {
  return typeof value === "string" && DEVICE_ID_RE.test(value);
}

/**
 * 读取经 Egg 签名校验的设备 Cookie
 * @param {Egg.Context} ctx egg context
 * @return {string|null} 已校验设备 ID
 */
function getAuthenticatedDeviceId(ctx) {
  const deviceId = ctx.cookies.get(DEVICE_COOKIE_NAME, { signed: true });
  return isValidDeviceId(deviceId) ? deviceId : null;
}

/**
 * 强制要求已签名设备身份，失败抛 401
 * @param {Egg.Context} ctx egg context
 * @return {string} 已校验设备 ID
 */
function requireAuthenticatedDeviceId(ctx) {
  const deviceId = getAuthenticatedDeviceId(ctx);
  if (!deviceId) {
    throw new UnauthorizedException("设备身份未初始化或已失效，请刷新页面重试");
  }
  return deviceId;
}

/**
 * 使用 Egg 内置签名能力签发设备身份 Cookie（覆盖历史保留期）
 * @param {Egg.Context} ctx egg context
 * @param {string} deviceId 服务端分配的设备 ID
 */
function issueDeviceCookie(ctx, deviceId) {
  const retentionDays = Math.max(Number(ctx.app.config.transfer.recordRetentionDays) || 30, 30);
  const forwardedProto = String(ctx.headers["x-forwarded-proto"] || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  const isSecure = Boolean(ctx.secure || forwardedProto === "https");

  ctx.cookies.set(DEVICE_COOKIE_NAME, deviceId, {
    httpOnly: true,
    signed: true,
    path: "/",
    sameSite: "lax",
    secure: isSecure,
    maxAge: retentionDays * 24 * 60 * 60 * 1000,
  });
}

/**
 * 校验 WebSocket 握手请求来源（同源校验，支持非默认端口如 :8080 与反向代理覆盖头）
 * @param {import('http').IncomingMessage} req HTTP upgrade request
 * @return {boolean} 来源是否合法
 */
function isValidWsOrigin(req) {
  const headers = (req && req.headers) || {};
  const originHeader = headers.origin;
  if (!originHeader || typeof originHeader !== "string") {
    return false;
  }
  let parsedOrigin;
  try {
    parsedOrigin = new URL(originHeader);
  } catch {
    return false;
  }
  if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") {
    return false;
  }

  const forwardedHost = String(headers["x-forwarded-host"] || "")
    .split(",")[0]
    .trim();
  const rawExpectedHost = (forwardedHost || headers.host || "").trim();
  if (!rawExpectedHost) {
    return false;
  }

  const forwardedProto = String(headers["x-forwarded-proto"] || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  if (forwardedProto && forwardedProto !== "http" && forwardedProto !== "https") {
    return false;
  }
  const expectedProto = forwardedProto ? `${forwardedProto}:` : parsedOrigin.protocol;
  if (expectedProto !== parsedOrigin.protocol) {
    return false;
  }

  let normalizedExpectedHost;
  try {
    normalizedExpectedHost = new URL(`${expectedProto}//${rawExpectedHost}`).host.toLowerCase();
  } catch {
    return false;
  }

  return parsedOrigin.host.toLowerCase() === normalizedExpectedHost;
}

/**
 * 校验 WebSocket 握手来源与签名设备 Cookie（与 HTTP 共享同一 Egg 签名 Cookie 实现）
 * 注意：必须构造显式包含 headers 的普通对象传给 createAnonymousContext，
 * 避免 Node.js IncomingMessage 上的 headers 属性在 Egg 浅拷贝时丢失。
 * @param {Egg.Application} app egg application
 * @param {import('http').IncomingMessage} req HTTP upgrade request
 * @return {{ ok: boolean, status?: number, reason?: string, deviceId?: string }} 校验结果
 */
function verifyWsUpgradeAuth(app, req) {
  if (!isValidWsOrigin(req)) {
    return { ok: false, status: 403, reason: "Invalid WebSocket Origin" };
  }

  const anonReq = {
    headers: { ...((req && req.headers) || {}) },
    url: (req && req.url) || "/ws/transfer",
    method: (req && req.method) || "GET",
    socket: {
      remoteAddress: (req && req.socket && req.socket.remoteAddress) || "127.0.0.1",
      remotePort: (req && req.socket && req.socket.remotePort) || 0,
    },
  };
  const ctx = app.createAnonymousContext(anonReq);
  const deviceId = getAuthenticatedDeviceId(ctx);
  if (!deviceId) {
    return { ok: false, status: 401, reason: "Unauthorized Device Cookie" };
  }

  return { ok: true, deviceId };
}

module.exports = {
  isValidDeviceId,
  getAuthenticatedDeviceId,
  requireAuthenticatedDeviceId,
  issueDeviceCookie,
  isValidWsOrigin,
  verifyWsUpgradeAuth,
};
