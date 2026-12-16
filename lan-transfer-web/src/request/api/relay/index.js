/**
 * 流式中继二进制上行（独立于普通 JSON axios 封装，支持进度回调、续传偏移与中断）
 */
export function uploadRelayFile({ sessionId, fileIndex, attempt = 0, offset = 0, file, onProgress, signal }) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const params = new URLSearchParams({
      attempt: String(attempt),
      offset: String(offset),
    });
    const url = `/api/relay/${encodeURIComponent(sessionId)}/${fileIndex}/upload?${params.toString()}`;
    const bodyBlob = offset > 0 ? file.slice(offset) : file;

    xhr.open("POST", url, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.setRequestHeader("X-File-Name", encodeURIComponent(file.name));
    xhr.setRequestHeader("X-File-Offset", String(offset));
    xhr.setRequestHeader("X-File-Size", String(bodyBlob.size));
    xhr.setRequestHeader("X-File-Mime", file.type || "application/octet-stream");

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && typeof onProgress === "function") {
        onProgress(event.loaded, event.total);
      }
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
      } else {
        let serverMsg = "";
        try {
          const parsed = JSON.parse(xhr.responseText);
          serverMsg = parsed && parsed.message ? `：${parsed.message}` : "";
        } catch {
          // 非 JSON 响应忽略
        }
        reject(new Error(`流式中继上传失败 (HTTP ${xhr.status})${serverMsg}`));
      }
    };

    xhr.onerror = () => reject(new Error("流式中继上传网络中断"));
    xhr.onabort = () => reject(new Error("传输已取消"));

    if (signal) {
      if (signal.aborted) {
        xhr.abort();
        return;
      }
      signal.addEventListener("abort", () => xhr.abort(), { once: true });
    }

    xhr.send(bodyBlob);
  });
}

export function getRelayDownloadUrl(sessionId, fileIndex, { attempt = 0, offset = 0 } = {}) {
  const params = new URLSearchParams({
    attempt: String(attempt),
    offset: String(offset),
  });
  return `/api/relay/${encodeURIComponent(sessionId)}/${fileIndex}/download?${params.toString()}`;
}
