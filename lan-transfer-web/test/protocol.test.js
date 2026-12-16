import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  encodeChunkFrame,
  decodeChunkFrame,
  sanitizeFileName,
  sanitizeRelativePath,
  formatBytes,
} from "../src/utils/transfer/protocol.js";

describe("Web 端 14 字节二进制分片帧与路径清洗测试", () => {
  it("应正确封包与解包二进制分片并检测篡改", () => {
    const payload = new Uint8Array([1, 2, 3, 4, 255, 128, 42]);
    const frame = encodeChunkFrame(3, 99, payload);
    const decoded = decodeChunkFrame(frame);

    assert.equal(decoded.fileIndex, 3);
    assert.equal(decoded.chunkIndex, 99);
    assert.deepEqual(Array.from(decoded.payload), Array.from(payload));

    const tampered = frame.slice(0);
    new Uint8Array(tampered)[14] ^= 0xff;
    assert.throws(() => decodeChunkFrame(tampered), /校验失败/);
  });

  it("应安全清洗文件名、相对路径与字节格式化", () => {
    assert.equal(sanitizeFileName("../../a:b*c.mp4"), "a_b_c.mp4");
    assert.equal(sanitizeRelativePath("D:\\foo\\..\\bar\\1.jpg"), "foo/bar/1.jpg");
    assert.equal(formatBytes(1024 * 1024 * 5), "5.00 MB");
  });
});
