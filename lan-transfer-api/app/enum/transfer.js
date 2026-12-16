"use strict";

module.exports = {
  DEVICE_COOKIE_NAME: "lan_device_id",
  MAX_TRANSFER_FILE_COUNT: 2000,
  DEVICE_TYPE: {
    DESKTOP: 10,
    MOBILE: 20,
    TABLET: 30,
    UNKNOWN: 90,
  },
  ROOM_STATUS: {
    ACTIVE: 10,
    CLOSED: 20,
    EXPIRED: 30,
  },
  TRANSFER_TYPE: {
    FILE: 10,
    FOLDER: 20,
    MEDIA: 30,
    TEXT: 40,
  },
  TRANSPORT_MODE: {
    P2P_WEBRTC: 10,
    RELAY_STREAM: 20,
  },
  RECORD_STATUS: {
    TRANSFERRING: 10,
    COMPLETED: 20,
    FAILED: 30,
    CANCELLED: 40,
    REJECTED: 50,
  },
  SESSION_STATUS: {
    PENDING: "pending",
    ACCEPTED: "accepted",
    COMPLETED: "completed",
    FAILED: "failed",
    CANCELLED: "cancelled",
    REJECTED: "rejected",
  },
  TERMINAL_SESSION_STATUSES: new Set(["completed", "failed", "cancelled", "rejected"]),
  REDIS: {
    PRESENCE_TTL_SECONDS: 60,
    SESSION_TTL_SECONDS: 7200,
    DEVICE_PREFIX: "lan:presence:device:",
    SUBNET_PREFIX: "lan:presence:subnet:",
    GLOBAL_SET: "lan:presence:global",
    ROOM_MEMBERS_PREFIX: "lan:room:members:",
    ROOM_ALLOWED_PREFIX: "lan:room:allowed:",
    DEVICE_ROOM_PREFIX: "lan:device:room:",
    SESSION_PREFIX: "lan:session:",
    WORKER_CHANNEL_PREFIX: "lan:ws:worker:",
    BROADCAST_CHANNEL: "lan:ws:broadcast",
  },
};
