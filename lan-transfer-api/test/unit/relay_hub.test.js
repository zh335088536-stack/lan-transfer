"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const RelayHub = require("../../app/lib/relay_hub");

describe("RelayHub 零落盘内存流式中继测试", () => {
  it("应支持发送端与接收端配对流式直传并自动释放通道", async () => {
    const hub = new RelayHub({ maxStreams: 5, pairTimeoutMs: 2000 });
    const key = "session123:0";
    const sourceData = Buffer.from("hello-intranet-ultra-fast-transfer-".repeat(1000));

    const receiverPromise = hub.attachReceiver(key);
    const passThrough = hub.attachSender(key, {
      fileName: "demo.bin",
      fileSize: sourceData.length,
      mimeType: "application/octet-stream",
    });

    const uploadPromise = pipeline(Readable.from([sourceData]), passThrough);
    const { stream, meta } = await receiverPromise;
    assert.equal(meta.fileName, "demo.bin");
    assert.equal(meta.fileSize, sourceData.length);

    const chunks = [];
    for await (const chunk of stream) {
      chunks.push(chunk);
    }
    await uploadPromise;

    const received = Buffer.concat(chunks);
    assert.equal(Buffer.compare(received, sourceData), 0);
    assert.equal(hub.getActiveCount(), 0);
  });

  it("应在超过最大并发通道数时拒绝新连接", () => {
    const hub = new RelayHub({ maxStreams: 1, pairTimeoutMs: 2000 });
    hub.attachSender("sessA:0", { fileName: "a.bin", fileSize: 10 });

    assert.throws(
      () => hub.attachSender("sessB:0", { fileName: "b.bin", fileSize: 10 }),
      (err) => err.status === 503
    );

    hub.closeAll();
    assert.equal(hub.getActiveCount(), 0);
  });

  it("应在配对超时后自动销毁通道", async () => {
    const hub = new RelayHub({ maxStreams: 5, pairTimeoutMs: 60 });
    await assert.rejects(
      () => hub.attachReceiver("timeout_sess:0"),
      (err) => err.status === 408
    );
    assert.equal(hub.getActiveCount(), 0);
  });
});
