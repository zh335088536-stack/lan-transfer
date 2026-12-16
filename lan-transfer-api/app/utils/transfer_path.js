"use strict";

const { DEVICE_TYPE } = require("../enum/transfer");

// 过滤控制字符与 Windows/POSIX 非法文件名字符
// eslint-disable-next-line no-control-regex
const ILLEGAL_FILENAME_RE = /[\u0000-\u001f<>:"/\\|?*]/g;

/**
 * 安全清洗单个文件名，防止路径穿越和非法字符导致落盘失败
 * @param {string} rawName 原始文件名
 * @return {string} 安全文件名
 */
function sanitizeFileName(rawName) {
  if (typeof rawName !== "string") {
    return "unnamed_file";
  }
  const baseName = rawName.replace(/\\/g, "/").split("/").pop();
  const cleaned = baseName
    .replace(ILLEGAL_FILENAME_RE, "_")
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return "unnamed_file";
  }
  return cleaned.slice(0, 200);
}

/**
 * 安全清洗文件夹相对路径，移除绝对前缀与 `..` 路径穿越段
 * @param {string|null|undefined} rawPath 原始相对路径
 * @return {string|null} 安全相对路径
 */
function sanitizeRelativePath(rawPath) {
  if (typeof rawPath !== "string" || rawPath.trim() === "") {
    return null;
  }
  const normalized = rawPath.replace(/\\/g, "/").replace(/^[A-Za-z]:/, "");
  const segments = normalized
    .split("/")
    .map((seg) => seg.trim())
    .filter((seg) => seg !== "" && seg !== "." && seg !== "..")
    .map((seg) => sanitizeFileName(seg));

  if (segments.length === 0) {
    return null;
  }
  return segments.join("/").slice(0, 500);
}

/**
 * 归一化内网客户端 IP（去除 IPv6 映射前缀）
 * @param {string} rawIp 原始 IP 字符串
 * @return {string} 归一化后的 IP
 */
function normalizeIp(rawIp) {
  if (typeof rawIp !== "string" || rawIp.trim() === "") {
    return "127.0.0.1";
  }
  const first = rawIp.split(",")[0].trim();
  if (first.startsWith("::ffff:")) {
    return first.slice(7);
  }
  if (first === "::1") {
    return "127.0.0.1";
  }
  return first;
}

/**
 * 从 Egg Context 或 Node IncomingMessage 提取真实客户端 IP
 * @param {object} headers HTTP 请求头
 * @param {string} fallbackIp 兜底 socket IP
 * @return {string} 客户端 IP
 */
function extractClientIp(headers, fallbackIp) {
  const forwarded = headers["x-forwarded-for"];
  if (forwarded) {
    return normalizeIp(String(forwarded));
  }
  const realIp = headers["x-real-ip"];
  if (realIp) {
    return normalizeIp(String(realIp));
  }
  return normalizeIp(fallbackIp || "127.0.0.1");
}

/**
 * 按 IPv4 /24 提取局域网网段分组键
 * @param {string} ip 归一化后的 IP
 * @return {string} 网段键
 */
function extractSubnetKey(ip) {
  const parts = String(ip).split(".");
  if (parts.length === 4) {
    return `${parts[0]}.${parts[1]}.${parts[2]}`;
  }
  return "local";
}

/**
 * 解析 User-Agent 识别设备类型、操作系统与浏览器
 * @param {string} ua User-Agent 字符串
 * @return {{ device_type: number, os_name: string, browser_name: string }} 解析结果
 */
function parseUserAgent(ua) {
  const text = typeof ua === "string" ? ua : "";
  let osName = "Unknown";
  let deviceType = DEVICE_TYPE.DESKTOP;

  if (/iPad|Tablet|PlayBook/i.test(text)) {
    deviceType = DEVICE_TYPE.TABLET;
    osName = /iPad/i.test(text) ? "iPadOS" : "Android";
  } else if (/iPhone|iPod/i.test(text)) {
    deviceType = DEVICE_TYPE.MOBILE;
    osName = "iOS";
  } else if (/Android/i.test(text)) {
    deviceType = /Mobile/i.test(text) ? DEVICE_TYPE.MOBILE : DEVICE_TYPE.TABLET;
    osName = "Android";
  } else if (/Windows/i.test(text)) {
    osName = "Windows";
  } else if (/Mac OS X|Macintosh/i.test(text)) {
    osName = "macOS";
  } else if (/Linux/i.test(text)) {
    osName = "Linux";
  }

  let browserName = "Browser";
  if (/MicroMessenger/i.test(text)) {
    browserName = "WeChat";
  } else if (/Edg\//i.test(text)) {
    browserName = "Edge";
  } else if (/Chrome\//i.test(text)) {
    browserName = "Chrome";
  } else if (/Firefox\//i.test(text)) {
    browserName = "Firefox";
  } else if (/Safari\//i.test(text)) {
    browserName = "Safari";
  }

  return {
    device_type: deviceType,
    os_name: osName,
    browser_name: browserName,
  };
}

module.exports = {
  sanitizeFileName,
  sanitizeRelativePath,
  normalizeIp,
  extractClientIp,
  extractSubnetKey,
  parseUserAgent,
};
