/**
 * 在发送前本地提取图片缩略图（< 15KB）与视频首帧/时长信息，供接收方弹窗直观预览
 */
function createImageThumbnail(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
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
        ctx.drawImage(img, 0, 0, width, height);
        const thumbnail = canvas.toDataURL("image/jpeg", 0.65);
        resolve({ thumbnail, width: img.width, height: img.height });
      } catch {
        resolve(null);
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    img.src = url;
  });
}

function createVideoPreview(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement("video");
    video.muted = true;
    video.preload = "metadata";
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      URL.revokeObjectURL(url);
      resolve(result);
    };

    const timer = setTimeout(() => finish(null), 2500);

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
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        clearTimeout(timer);
        finish({
          thumbnail: canvas.toDataURL("image/jpeg", 0.6),
          width: vw,
          height: vh,
          duration: Math.round(video.duration || 0),
        });
      } catch {
        clearTimeout(timer);
        finish(null);
      }
    };

    video.onerror = () => {
      clearTimeout(timer);
      finish(null);
    };

    video.src = url;
  });
}

export async function generateMediaPreviews(entries) {
  const previews = [];
  // 最多提取前 6 个媒体文件的预览图，控制信令包体积在安全阈值内
  const limit = Math.min(entries.length, 6);
  for (let i = 0; i < limit; i += 1) {
    const { file } = entries[i];
    if (file.type.startsWith("image/")) {
      const info = await createImageThumbnail(file);
      if (info) previews.push({ fileIndex: i, kind: "image", ...info });
    } else if (file.type.startsWith("video/")) {
      const info = await createVideoPreview(file);
      if (info) previews.push({ fileIndex: i, kind: "video", ...info });
    }
  }
  return previews;
}
