const IMAGE_PREVIEW_TIMEOUT_MS = 1500;
const VIDEO_PREVIEW_TIMEOUT_MS = 2500;
const TOTAL_PREVIEW_BUDGET_MS = 3000;

/**
 * 在发送前本地提取图片缩略图（< 15KB）与视频首帧/时长信息，供接收方弹窗直观预览；
 * 严格设置单图与总预算超时，避免 iPhone Safari 选多张 HEIC / iCloud 照片时缩略图解码卡死导致无法发送。
 */
function createImageThumbnail(file) {
  return new Promise((resolve) => {
    if (typeof URL === "undefined" || typeof Image === "undefined" || typeof document === "undefined") {
      resolve(null);
      return;
    }
    let url = "";
    try {
      url = URL.createObjectURL(file);
    } catch {
      resolve(null);
      return;
    }
    const img = new Image();
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      if (url) {
        URL.revokeObjectURL(url);
      }
      resolve(result);
    };
    const timer = setTimeout(() => finish(null), IMAGE_PREVIEW_TIMEOUT_MS);

    img.onload = () => {
      try {
        const maxWidth = 280;
        const scale = img.width > maxWidth ? maxWidth / img.width : 1;
        const width = Math.max(1, Math.round(img.width * scale));
        const height = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          finish(null);
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);
        const thumbnail = canvas.toDataURL("image/jpeg", 0.65);
        finish({ thumbnail, width: img.width, height: img.height });
      } catch {
        finish(null);
      }
    };
    img.onerror = () => finish(null);
    img.src = url;
  });
}

function createVideoPreview(file) {
  return new Promise((resolve) => {
    if (typeof URL === "undefined" || typeof document === "undefined") {
      resolve(null);
      return;
    }
    let url = "";
    try {
      url = URL.createObjectURL(file);
    } catch {
      resolve(null);
      return;
    }
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "metadata";
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.onloadeddata = null;
      video.onerror = null;
      if (url) {
        URL.revokeObjectURL(url);
      }
      resolve(result);
    };

    const timer = setTimeout(() => finish(null), VIDEO_PREVIEW_TIMEOUT_MS);

    video.onloadeddata = () => {
      try {
        const maxWidth = 280;
        const vw = video.videoWidth || 320;
        const vh = video.videoHeight || 180;
        const scale = vw > maxWidth ? maxWidth / vw : 1;
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(vw * scale));
        canvas.height = Math.max(1, Math.round(vh * scale));
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          finish(null);
          return;
        }
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        finish({
          thumbnail: canvas.toDataURL("image/jpeg", 0.6),
          width: vw,
          height: vh,
          duration: Math.round(video.duration || 0),
        });
      } catch {
        finish(null);
      }
    };

    video.onerror = () => finish(null);
    video.src = url;
  });
}

export async function generateMediaPreviews(entries) {
  const previews = [];
  // 最多提取前 6 个媒体文件的预览图，且总耗时不超过 3 秒，超时直接跳过剩余预览不阻塞发送
  const limit = Math.min(entries.length, 6);
  const deadline = Date.now() + TOTAL_PREVIEW_BUDGET_MS;
  for (let i = 0; i < limit; i += 1) {
    if (Date.now() >= deadline) break;
    const { file } = entries[i];
    const mime = (file && file.type) || "";
    if (mime.startsWith("image/")) {
      const info = await createImageThumbnail(file);
      if (info) previews.push({ fileIndex: i, kind: "image", ...info });
    } else if (mime.startsWith("video/")) {
      const info = await createVideoPreview(file);
      if (info) previews.push({ fileIndex: i, kind: "video", ...info });
    }
  }
  return previews;
}
