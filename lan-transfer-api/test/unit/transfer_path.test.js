"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  sanitizeFileName,
  sanitizeRelativePath,
  extractClientIp,
  extractSubnetKey,
  parseUserAgent,
} = require("../../app/utils/transfer_path");
const { DEVICE_TYPE } = require("../../app/enum/transfer");

describe("transfer_path 工具测试", () => {
  it("应清洗文件名中的路径穿越与 Windows 非法字符", () => {
    assert.equal(sanitizeFileName("../../etc/passwd"), "passwd");
    assert.equal(sanitizeFileName('demo:video*1?"test".mp4'), "demo_video_1__test_.mp4");
    assert.equal(sanitizeFileName("..."), "unnamed_file");
    assert.equal(sanitizeFileName("项目方案 v2.pdf"), "项目方案 v2.pdf");
  });

  it("应清洗文件夹相对路径并移除 .. 和盘符前缀", () => {
    assert.equal(sanitizeRelativePath("C:\\Users\\..\\docs\\img\\a.png"), "Users/docs/img/a.png");
    assert.equal(sanitizeRelativePath("/../../secret/file.txt"), "secret/file.txt");
    assert.equal(sanitizeRelativePath("   "), null);
  });

  it("应正确提取客户端内网 IP 与 /24 网段键", () => {
    assert.equal(
      extractClientIp({ "x-forwarded-for": "::ffff:192.168.10.25, 10.0.0.1" }, "127.0.0.1"),
      "192.168.10.25"
    );
    assert.equal(extractSubnetKey("192.168.10.25"), "192.168.10");
    assert.equal(extractSubnetKey("::1"), "local");
  });

  it("应正确识别桌面端与移动端 UA", () => {
    const winChrome = parseUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36"
    );
    assert.equal(winChrome.device_type, DEVICE_TYPE.DESKTOP);
    assert.equal(winChrome.os_name, "Windows");
    assert.equal(winChrome.browser_name, "Chrome");

    const iphone = parseUserAgent(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1"
    );
    assert.equal(iphone.device_type, DEVICE_TYPE.MOBILE);
    assert.equal(iphone.os_name, "iOS");
    assert.equal(iphone.browser_name, "Safari");
  });
});
