import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateMediaPreviews } from "../src/utils/transfer/media_preview.js";

describe("media_preview 缩略图容错与超时保护", () => {
  it("模拟 iOS Safari 多选 HEIC 图片解码既不 onload 也不 onerror 时，必须在预算内返回而不阻塞发送", async () => {
    const prevImage = globalThis.Image;
    const prevDocument = globalThis.document;
    const prevCreateObjectURL = URL.createObjectURL;
    const prevRevokeObjectURL = URL.revokeObjectURL;

    let revokedCount = 0;
    URL.createObjectURL = () => "blob:fake-heic";
    URL.revokeObjectURL = () => {
      revokedCount += 1;
    };
    globalThis.document = {
      createElement: () => ({}),
    };
    // 故意既不触发 onload 也不触发 onerror，复现 Safari HEIC/iCloud 挂起
    globalThis.Image = class StalledImage {
      set src(_v) {
        // never loads
      }
    };

    try {
      const start = Date.now();
      const entries = [
        { file: { name: "IMG_1.HEIC", type: "image/heic", size: 2048 } },
        { file: { name: "IMG_2.HEIC", type: "image/heic", size: 2048 } },
        { file: { name: "IMG_3.HEIC", type: "image/heic", size: 2048 } },
      ];
      const previews = await generateMediaPreviews(entries);
      const elapsed = Date.now() - start;

      assert.deepEqual(previews, []);
      assert.ok(elapsed < 4200, `expected timeout within budget, got ${elapsed}ms`);
      assert.ok(revokedCount >= 1);
    } finally {
      globalThis.Image = prevImage;
      globalThis.document = prevDocument;
      URL.createObjectURL = prevCreateObjectURL;
      URL.revokeObjectURL = prevRevokeObjectURL;
    }
  });
});
