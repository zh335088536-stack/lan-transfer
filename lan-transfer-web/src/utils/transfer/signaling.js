/**
 * WebSocket 信令客户端：
 * - 身份与房间权限完全由服务端 HttpOnly 签名 Cookie 与 Redis 维护，不再通过 URL 传递 device_id / room_code
 * - 负责断线自动重连、25s 心跳保活、房间切换与点对点信令收发
 */
export class SignalingClient {
  constructor({ onStatusChange, onMessage, onOpen, getActiveSessionIds } = {}) {
    this.onStatusChange = onStatusChange;
    this.onMessage = onMessage;
    this.onOpen = onOpen;
    this.getActiveSessionIds = getActiveSessionIds;
    this.ws = null;
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    this.pongWatchdogTimer = null;
    this.reconnectAttempts = 0;
    this.hasConnectedOnce = false;
    this.welcomed = false;
    this.closedManually = false;
    this.connectWaiters = new Set();
    this.lifecycleBound = false;

    this.handleVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        this.checkAliveOrReconnect();
      }
    };
    this.handleOnline = () => {
      this.checkAliveOrReconnect();
    };
    this.handlePageShow = (event) => {
      if (event && event.persisted) {
        this.checkAliveOrReconnect();
      }
    };
  }

  buildUrl() {
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    return `${protocol}//${window.location.host}/ws/transfer`;
  }

  connect() {
    this.closedManually = false;
    this.bindLifecycleEvents();
    this.cleanupSocket();
    this.emitStatus("connecting");

    const ws = new WebSocket(this.buildUrl());
    this.ws = ws;

    ws.onopen = () => {
      const isReconnect = this.hasConnectedOnce;
      this.hasConnectedOnce = true;
      this.reconnectAttempts = 0;
      this.emitStatus("connected");
      this.startHeartbeat();
      if (typeof this.onOpen === "function") {
        this.onOpen({ isReconnect });
      }
    };

    ws.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      this.clearPongWatchdog();
      if (msg.type === "pong") return;
      if (msg.type === "welcome") {
        this.welcomed = true;
        this.resolveConnectWaiters(true);
      }
      if (typeof this.onMessage === "function") {
        this.onMessage(msg);
      }
    };

    ws.onclose = (event) => {
      this.welcomed = false;
      this.stopHeartbeat();
      this.clearPongWatchdog();
      if (event.code === 4001) {
        this.closedManually = true;
        this.unbindLifecycleEvents();
        this.emitStatus("replaced");
        this.resolveConnectWaiters(false);
        return;
      }
      this.emitStatus("disconnected");
      if (!this.closedManually) {
        this.scheduleReconnect();
      }
    };

    ws.onerror = () => {
      // onclose 会紧随触发重连
    };
  }

  /**
   * 手机端从相册/系统选图器返回前台或恢复网络时：
   * - 若连接已断，立即跳过指数退避重连
   * - 若连接表面仍 OPEN，发一次 ping 并设 2.5s 看门狗探测后台僵死连接
   */
  checkAliveOrReconnect() {
    if (this.closedManually) return;
    if (!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING) {
      this.reconnectAttempts = 0;
      this.connect();
      return;
    }
    if (this.ws.readyState === WebSocket.OPEN) {
      this.sendHeartbeatPing();
      this.armPongWatchdog();
    }
  }

  /**
   * 发送文件/文本前确保信令已就绪（收到 welcome）；
   * 解决手机从系统相册多选图片返回时 WS 尚未重连完成导致直接提示“信令未连接”的问题。
   */
  ensureConnected(timeoutMs = 8000) {
    if (this.closedManually) {
      return Promise.resolve(false);
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.welcomed) {
      return Promise.resolve(true);
    }
    if (!this.ws || (this.ws.readyState !== WebSocket.OPEN && this.ws.readyState !== WebSocket.CONNECTING)) {
      this.reconnectAttempts = 0;
      this.connect();
    }
    return new Promise((resolve) => {
      const waiter = {
        resolve: (ok) => {
          clearTimeout(timer);
          this.connectWaiters.delete(waiter);
          resolve(ok);
        },
      };
      const timer = setTimeout(() => {
        waiter.resolve(false);
      }, timeoutMs);
      this.connectWaiters.add(waiter);
    });
  }

  resolveConnectWaiters(ok) {
    for (const waiter of Array.from(this.connectWaiters)) {
      waiter.resolve(ok);
    }
  }

  bindLifecycleEvents() {
    if (this.lifecycleBound) return;
    this.lifecycleBound = true;
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", this.handleVisibilityChange);
    }
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("online", this.handleOnline);
      window.addEventListener("pageshow", this.handlePageShow);
    }
  }

  unbindLifecycleEvents() {
    if (!this.lifecycleBound) return;
    this.lifecycleBound = false;
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", this.handleVisibilityChange);
    }
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("online", this.handleOnline);
      window.removeEventListener("pageshow", this.handlePageShow);
    }
  }

  armPongWatchdog() {
    this.clearPongWatchdog();
    this.pongWatchdogTimer = setTimeout(() => {
      this.pongWatchdogTimer = null;
      if (!this.closedManually) {
        this.reconnectAttempts = 0;
        this.connect();
      }
    }, 2500);
  }

  clearPongWatchdog() {
    if (this.pongWatchdogTimer) {
      clearTimeout(this.pongWatchdogTimer);
      this.pongWatchdogTimer = null;
    }
  }

  sendHeartbeatPing() {
    const payload = { type: "ping", ts: Date.now() };
    if (typeof this.getActiveSessionIds === "function") {
      const activeIds = this.getActiveSessionIds();
      if (Array.isArray(activeIds) && activeIds.length > 0) {
        payload.activeSessionIds = activeIds.slice(0, 50);
      }
    }
    this.send(payload);
  }

  send(payload) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.ws.send(JSON.stringify(payload));
    return true;
  }

  updateNickname(nickname) {
    this.send({ type: "device:update", nickname });
  }

  joinRoom(roomCode) {
    this.send({ type: "room:join", room_code: roomCode });
  }

  leaveRoom() {
    this.send({ type: "room:leave" });
  }

  startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      this.sendHeartbeatPing();
    }, 25000);
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  scheduleReconnect() {
    if (this.reconnectTimer) return;
    const delay = Math.min(1000 * 2 ** this.reconnectAttempts, 10000);
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closedManually) {
        this.connect();
      }
    }, delay);
  }

  emitStatus(status) {
    if (typeof this.onStatusChange === "function") {
      this.onStatusChange(status);
    }
  }

  cleanupSocket() {
    this.welcomed = false;
    this.stopHeartbeat();
    this.clearPongWatchdog();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.onopen = null;
      this.ws.onmessage = null;
      this.ws.onclose = null;
      this.ws.onerror = null;
      if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
        this.ws.close(1000, "client_reconnect");
      }
      this.ws = null;
    }
  }

  close() {
    this.closedManually = true;
    this.unbindLifecycleEvents();
    this.cleanupSocket();
    this.resolveConnectWaiters(false);
  }
}
