import http from "@/request/http";

export function saveTransferRecord(data) {
  return http.post("/record/save", data);
}

export function listTransferRecords(params) {
  return http.get("/record/list", { params });
}

export function getSessionResult(sessionId, config = {}) {
  return http.get(`/record/session/${encodeURIComponent(sessionId)}`, config);
}
