import http from "@/request/http";

export function createRoom(data) {
  return http.post("/room/create", data);
}

export function joinRoom(data) {
  return http.post("/room/join", data);
}

export function leaveRoom() {
  return http.post("/room/leave");
}

export function closeRoom(data) {
  return http.post("/room/close", data);
}
