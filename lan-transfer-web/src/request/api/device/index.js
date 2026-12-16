import http from "@/request/http";

export function registerDevice(data) {
  return http.post("/device/register", data);
}

export function updateDeviceNickname(data) {
  return http.post("/device/nickname", data);
}

export function getClientConfig() {
  return http.get("/device/config");
}
