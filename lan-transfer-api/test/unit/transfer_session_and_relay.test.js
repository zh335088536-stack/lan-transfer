"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { Readable } = require("node:stream");
const { EventEmitter } = require("node:events");
const Cookies = require("egg-cookies");
const { WebSocket } = require("ws");
const TransferSessionStore = require("../../app/lib/transfer_session_store");
const RelayHub = require("../../app/lib/relay_hub");
const SignalingHub = require("../../app/lib/signaling_hub");
const RelayController = require("../../app/controller/relay");
const RecordService = require("../../app/service/record");
const deviceAuth = require("../../app/utils/device_auth");
const transferEnum = require("../../app/enum/transfer");
const transferPath = require("../../app/utils/transfer_path");

function createFakeRedis() {
  const kv = new Map();
  const ttls = new Map();
  const hashes = new Map();
  const sets = new Map();
  const pubsubListeners = [];

  const api = {
    async get(key) {
      return kv.has(key) ? kv.get(key) : null;
    },
    async set(key, val, ...args) {
      let nx = false;
      let ex = null;
      for (let i = 0; i < args.length; i += 1) {
        const token = String(args[i]).toUpperCase();
        if (token === "NX") nx = true;
        if (token === "EX" && i + 1 < args.length) {
          ex = Number(args[i + 1]);
          i += 1;
        }
      }
      if (nx && kv.has(key)) {
        return null;
      }
      kv.set(key, String(val));
      if (ex !== null) ttls.set(key, ex);
      return "OK";
    },
    async del(key) {
      kv.delete(key);
      ttls.delete(key);
      hashes.delete(key);
      sets.delete(key);
      return 1;
    },
    async expire(key, ttl) {
      if (kv.has(key) || hashes.has(key) || sets.has(key)) {
        ttls.set(key, Number(ttl));
        return 1;
      }
      return 0;
    },
    async ttl(key) {
      return ttls.has(key) ? ttls.get(key) : -2;
    },
    async eval(script, numKeys, key, ...argv) {
      const raw = kv.get(key);
      if (script.includes("if st == 'accepted' then")) {
        if (!raw) return ["not_found", "传输会话不存在或已过期"];
        const session = JSON.parse(raw);
        if (session.receiverDeviceId !== argv[0]) return ["err", "仅指定接收设备可确认接收"];
        if (["completed", "failed", "cancelled", "rejected"].includes(session.status)) {
          return ["terminal", raw];
        }
        if (session.status === "accepted") {
          return ["already_accepted", raw];
        }
        if (session.status !== "pending") return ["err", "该传输请求已处理"];
        session.status = "accepted";
        session.acceptedAt = Number(argv[1]);
        session.updatedAt = Number(argv[1]);
        const encoded = JSON.stringify(session);
        kv.set(key, encoded);
        ttls.set(key, Number(argv[2]));
        return ["ok", encoded];
      }
      if (script.includes("local nextStatus = ARGV[2]")) {
        if (!raw) return ["err", "传输会话不存在或已过期"];
        const session = JSON.parse(raw);
        const actor = argv[0];
        const nextStatus = argv[1];
        const isSender = session.senderDeviceId === actor;
        const isReceiver = session.receiverDeviceId === actor;
        if (!isSender && !isReceiver) return ["err", "无权操作该传输会话"];
        if (["completed", "failed", "cancelled", "rejected"].includes(session.status)) {
          return ["already", raw];
        }
        if (nextStatus === "completed") {
          if (!isReceiver) return ["err", "仅接收方可提交传输完成回执"];
          if (session.status !== "accepted") return ["err", "传输会话未处于已接受状态，不能确认完成"];
        } else if (nextStatus === "rejected") {
          if (!isReceiver || session.status !== "pending") return ["err", "当前状态不允许拒收"];
        } else if (nextStatus !== "failed" && nextStatus !== "cancelled") {
          return ["err", "非法的目标会话状态"];
        }
        session.status = nextStatus;
        if (argv[4]) session.transportMode = Number(argv[4]);
        if (argv[5]) session.avgSpeedBps = Number(argv[5]);
        if (argv[6]) session.deliveryMode = argv[6];
        if (argv[7]) session.errorMessage = argv[7];
        session.finishedAt = Number(argv[2]);
        session.updatedAt = Number(argv[2]);
        const encoded = JSON.stringify(session);
        kv.set(key, encoded);
        ttls.set(key, Number(argv[3]));
        return ["ok", encoded];
      }
      if (script.includes("session.transportMode = tonumber")) {
        if (!raw) return null;
        const session = JSON.parse(raw);
        if (["completed", "failed", "cancelled", "rejected"].includes(session.status)) return raw;
        session.transportMode = Number(argv[0]) || session.transportMode;
        session.updatedAt = Number(argv[1]);
        const encoded = JSON.stringify(session);
        kv.set(key, encoded);
        ttls.set(key, Number(argv[2]));
        return encoded;
      }
      if (script.includes("session.recordSaved =")) {
        if (!raw) return null;
        const session = JSON.parse(raw);
        session.recordSaved = argv[0] === "1";
        session.updatedAt = Number(argv[1]);
        const encoded = JSON.stringify(session);
        kv.set(key, encoded);
        return encoded;
      }
      if (script.includes("if session.status ~= 'accepted'")) {
        if (!raw) return 0;
        const session = JSON.parse(raw);
        if (session.senderDeviceId !== argv[0] && session.receiverDeviceId !== argv[0]) return 0;
        if (session.status !== "accepted") return 0;
        ttls.set(key, Number(argv[1]));
        return 1;
      }
      throw new Error("Unsupported Lua script in fakeRedis");
    },
    async hset(key, obj) {
      const cur = hashes.get(key) || {};
      hashes.set(key, { ...cur, ...obj });
      return 1;
    },
    async hget(key, field) {
      const cur = hashes.get(key);
      return cur ? cur[field] || null : null;
    },
    async hgetall(key) {
      return hashes.get(key) ? { ...hashes.get(key) } : {};
    },
    async sadd(key, ...members) {
      if (!sets.has(key)) sets.set(key, new Set());
      const s = sets.get(key);
      for (const m of members) s.add(m);
      return members.length;
    },
    async srem(key, ...members) {
      const s = sets.get(key);
      if (!s) return 0;
      for (const m of members) s.delete(m);
      return members.length;
    },
    async smembers(key) {
      return sets.has(key) ? Array.from(sets.get(key)) : [];
    },
    async sismember(key, member) {
      return sets.has(key) && sets.get(key).has(member) ? 1 : 0;
    },
    async publish(channel, message) {
      for (const sub of pubsubListeners) {
        if (sub.channels.has(channel)) {
          sub.emit("message", channel, message);
        }
      }
      return 1;
    },
    duplicate() {
      const sub = new EventEmitter();
      sub.channels = new Set();
      sub.subscribe = async (...channels) => {
        for (const ch of channels) sub.channels.add(ch);
      };
      sub.quit = async () => {
        const idx = pubsubListeners.indexOf(sub);
        if (idx >= 0) pubsubListeners.splice(idx, 1);
      };
      pubsubListeners.push(sub);
      return sub;
    },
    pipeline() {
      const ops = [];
      const pipe = {
        hset(k, v) {
          ops.push(() => api.hset(k, v));
          return pipe;
        },
        hgetall(k) {
          ops.push(() => api.hgetall(k));
          return pipe;
        },
        set(k, v) {
          ops.push(() => api.set(k, v));
          return pipe;
        },
        del(k) {
          ops.push(() => api.del(k));
          return pipe;
        },
        expire(k, ttl) {
          ops.push(() => api.expire(k, ttl));
          return pipe;
        },
        sadd(k, ...m) {
          ops.push(() => api.sadd(k, ...m));
          return pipe;
        },
        srem(k, ...m) {
          ops.push(() => api.srem(k, ...m));
          return pipe;
        },
        async exec() {
          const results = [];
          for (const op of ops) {
            results.push([null, await op()]);
          }
          return results;
        },
      };
      return pipe;
    },
  };
  return api;
}

function createMockWs() {
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.sent = [];
  ws.send = (raw) => {
    ws.sent.push(JSON.parse(raw));
  };
  ws.close = (code, reason) => {
    ws.readyState = 3;
    ws.closedWith = { code, reason };
  };
  return ws;
}

describe("设备鉴权、真实 Egg Cookie 升级握手、原子会话与中继控制器测试", () => {
  it("真实 IncomingMessage + Egg 签名 Cookie + SignalingHub 升级握手应返回 101 与 welcome，并拦截错误来源或缺失 Cookie", async () => {
    const redis = createFakeRedis();
    const keys = ["lan-transfer-test-secret-key-01"];

    // 模拟 Egg 3.x createAnonymousContext 的真实行为：for (const key in req)
    // Node.js 22 IncomingMessage.prototype.headers 不可枚举，验证 device_auth 传普通对象后可正确提取签名 Cookie
    function createEggLikeAnonymousContext(req) {
      const request = {
        headers: { host: "127.0.0.1" },
        method: "GET",
        url: "/",
        socket: { remoteAddress: "127.0.0.1" },
      };
      if (req) {
        for (const key in req) {
          if (key === "headers" || key === "socket") {
            Object.assign(request[key], req[key]);
          } else {
            request[key] = req[key];
          }
        }
      }
      const resHeaders = {};
      const mockCtx = {
        request,
        req: request,
        headers: request.headers,
        res: {
          getHeader: (n) => resHeaders[n.toLowerCase()],
          setHeader: (n, v) => {
            resHeaders[n.toLowerCase()] = v;
          },
        },
        response: {
          get: (n) => resHeaders[n.toLowerCase()],
          set: (n, v) => {
            resHeaders[n.toLowerCase()] = v;
          },
        },
        get: (n) => request.headers[n.toLowerCase()],
        set: (n, v) => {
          resHeaders[n.toLowerCase()] = v;
        },
        secure: request.headers["x-forwarded-proto"] === "https",
        app: { config: { transfer: { recordRetentionDays: 30 } } },
        model: { Device: { findByPk: async (id) => ({ id, nickname: `Device-${id.slice(0, 4)}` }) } },
        service: { room: { getAuthorizedRoom: async () => null } },
      };
      mockCtx.cookies = new Cookies(mockCtx, keys);
      return mockCtx;
    }

    const app = {
      redis,
      config: { transfer: { discoveryScope: "global", recordRetentionDays: 30 } },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      createAnonymousContext: createEggLikeAnonymousContext,
    };

    const server = http.createServer((req, res) => {
      if (req.url === "/device/register") {
        const ctx = createEggLikeAnonymousContext({
          headers: { ...req.headers },
          url: req.url,
          method: req.method,
        });
        const deviceId = "dev-real-cookie-1001";
        deviceAuth.issueDeviceCookie(ctx, deviceId);
        const setCookie = ctx.res.getHeader("set-cookie");
        res.writeHead(200, { "Content-Type": "application/json", "Set-Cookie": setCookie });
        res.end(JSON.stringify({ code: 200, data: { id: deviceId } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const hub = new SignalingHub(app);
    await hub.attach(server);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;

    try {
      // 1. 通过真实 HTTP 注册拿到 Egg 签发的签名 Cookie
      const regRes = await fetch(`http://127.0.0.1:${port}/device/register`, { method: "POST" });
      assert.equal(regRes.status, 200);
      const rawSetCookies = regRes.headers.getSetCookie();
      assert.ok(rawSetCookies.length >= 2);
      const cookieHeader = rawSetCookies.map((c) => c.split(";")[0]).join("; ");

      // 2. 用带非默认端口的同源 Origin + 签名 Cookie 建立真实 WS，应返回 101 并收到 welcome
      const wsSuccess = await new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/transfer`, {
          headers: {
            Origin: `http://127.0.0.1:${port}`,
            "X-Forwarded-Host": `127.0.0.1:${port}`,
            "X-Forwarded-Proto": "http",
            Cookie: cookieHeader,
          },
        });
        let upgradeStatus = 0;
        ws.on("upgrade", (res) => {
          upgradeStatus = res.statusCode;
        });
        ws.on("message", (raw) => {
          const msg = JSON.parse(raw.toString("utf8"));
          if (msg.type === "welcome") {
            ws.close();
            resolve({ upgradeStatus, msg });
          }
        });
        ws.on("error", reject);
      });
      assert.equal(wsSuccess.upgradeStatus, 101);
      assert.equal(wsSuccess.msg.device.id, "dev-real-cookie-1001");

      // 3. 错误 Origin 应返回 403
      const badOriginCode = await new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/transfer`, {
          headers: { Origin: "http://evil.local:8080", Cookie: cookieHeader },
        });
        ws.on("unexpected-response", (_req, res) => resolve(res.statusCode));
      });
      assert.equal(badOriginCode, 403);

      // 4. 缺少或篡改签名 Cookie 应返回 401
      const noCookieCode = await new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/transfer`, {
          headers: { Origin: `http://127.0.0.1:${port}` },
        });
        ws.on("unexpected-response", (_req, res) => resolve(res.statusCode));
      });
      assert.equal(noCookieCode, 401);
    } finally {
      await hub.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("TransferSessionStore 应使用 SET NX 防覆盖、Lua 原子终态不覆写，且强制 2000 文件上限与心跳续期", async () => {
    const redis = createFakeRedis();
    const store = new TransferSessionStore({ redis }, { ttlSeconds: 120, maxFileCount: 2000 });

    const first = await store.create({
      sessionId: "sess_atomic_001",
      senderDeviceId: "sender-1111",
      senderNickname: "PC-A",
      senderIp: "192.168.1.10",
      receiverDeviceId: "receiver-2222",
      receiverNickname: "PC-B",
      receiverIp: "192.168.1.20",
      transferType: 10,
      filesMeta: [{ name: "report.pdf", size: 1024, mime: "application/pdf" }],
    });
    assert.equal(first.created, true);

    // 同参与方重复提交同 sessionId -> 幂等返回原会话
    const dup = await store.create({
      sessionId: "sess_atomic_001",
      senderDeviceId: "sender-1111",
      senderNickname: "PC-A",
      senderIp: "192.168.1.10",
      receiverDeviceId: "receiver-2222",
      receiverNickname: "PC-B",
      receiverIp: "192.168.1.20",
      transferType: 10,
      filesMeta: [{ name: "report.pdf", size: 1024, mime: "application/pdf" }],
    });
    assert.equal(dup.created, false);
    assert.equal(dup.idempotent, true);

    // 第三方以同 sessionId 试图覆盖 -> 明确冲突，原会话完好无损
    const hijacked = await store.create({
      sessionId: "sess_atomic_001",
      senderDeviceId: "attacker-9999",
      senderNickname: "Evil",
      senderIp: "192.168.1.99",
      receiverDeviceId: "receiver-2222",
      receiverNickname: "PC-B",
      receiverIp: "192.168.1.20",
      transferType: 10,
      filesMeta: [{ name: "fake.exe", size: 666 }],
    });
    assert.equal(hijacked.created, false);
    assert.equal(hijacked.conflict, true);
    assert.equal((await store.get("sess_atomic_001")).senderDeviceId, "sender-1111");

    // 仅 accepted 状态且参与方可心跳续期
    assert.equal(await store.touchActiveSession("sender-1111", "sess_atomic_001"), false);
    const okAccept = await store.accept("sess_atomic_001", "receiver-2222");
    assert.equal(okAccept.ok, true);
    assert.equal(await store.touchActiveSession("attacker-9999", "sess_atomic_001"), false);
    assert.equal(await store.touchActiveSession("sender-1111", "sess_atomic_001"), true);

    // 并发提交完成与取消：只有一个胜出，后续返回 alreadyFinalized 且迟到 updateTransportMode 不覆盖终态
    const [r1, r2] = await Promise.all([
      store.finalize("sess_atomic_001", {
        actorDeviceId: "receiver-2222",
        nextStatus: "completed",
        deliveryMode: "saved",
      }),
      store.finalize("sess_atomic_001", {
        actorDeviceId: "sender-1111",
        nextStatus: "cancelled",
      }),
    ]);
    assert.equal([r1.alreadyFinalized, r2.alreadyFinalized].filter((v) => !v).length, 1);
    const finalStatus = (await store.get("sess_atomic_001")).status;

    // 迟到的切中继不能覆盖终态，markRecordSaved 只修改 recordSaved 字段
    await store.updateTransportMode("sess_atomic_001", 20);
    await store.markRecordSaved("sess_atomic_001", true);
    const afterLate = await store.get("sess_atomic_001");
    assert.equal(afterLate.status, finalStatus);
    assert.equal(afterLate.recordSaved, true);
    // 已进入终态后不再续期
    assert.equal(await store.touchActiveSession("sender-1111", "sess_atomic_001"), false);

    // 文件数边界：1999 / 2000 通过，2001 明确拒绝且不创建会话
    const makeFiles = (n) => Array.from({ length: n }, (_, i) => ({ name: `f${i}.txt`, size: 1 }));
    const res1999 = await store.create({
      sessionId: "sess_cnt_1999",
      senderDeviceId: "sender-1111",
      senderNickname: "A",
      senderIp: "10.0.0.1",
      receiverDeviceId: "receiver-2222",
      receiverNickname: "B",
      receiverIp: "10.0.0.2",
      transferType: 20,
      filesMeta: makeFiles(1999),
    });
    assert.equal(res1999.created, true);
    assert.equal(res1999.session.filesMeta.length, 1999);

    const res2000 = await store.create({
      sessionId: "sess_cnt_2000",
      senderDeviceId: "sender-1111",
      senderNickname: "A",
      senderIp: "10.0.0.1",
      receiverDeviceId: "receiver-2222",
      receiverNickname: "B",
      receiverIp: "10.0.0.2",
      transferType: 20,
      filesMeta: makeFiles(2000),
    });
    assert.equal(res2000.created, true);
    assert.equal(res2000.session.filesMeta.length, 2000);

    await assert.rejects(
      () =>
        store.create({
          sessionId: "sess_cnt_2001",
          senderDeviceId: "sender-1111",
          senderNickname: "A",
          senderIp: "10.0.0.1",
          receiverDeviceId: "receiver-2222",
          receiverNickname: "B",
          receiverIp: "10.0.0.2",
          transferType: 20,
          filesMeta: makeFiles(2001),
        }),
      /2000/
    );
    assert.equal(await store.get("sess_cnt_2001"), null);
  });

  it("RecordService.saveFromSession 应对竞争写入唯一键碰撞核对归属与终态后幂等返回", async () => {
    const dbRows = new Map();
    const recordService = new RecordService({
      app: {
        enum: { transfer: transferEnum },
        utils: { transferPath },
      },
      model: {
        Record: {
          async findByPk(id) {
            const row = dbRows.get(id);
            return row ? { ...row, toJSON: () => ({ ...row }) } : null;
          },
          async create(data) {
            if (dbRows.has(data.id)) {
              const err = new Error("Duplicate");
              err.name = "SequelizeUniqueConstraintError";
              throw err;
            }
            dbRows.set(data.id, data);
            return { ...data, toJSON: () => ({ ...data }) };
          },
        },
      },
    });

    const session = {
      sessionId: "sess_db_race_1",
      senderDeviceId: "sender-1111",
      senderNickname: "A",
      senderIp: "10.0.0.1",
      receiverDeviceId: "receiver-2222",
      receiverNickname: "B",
      receiverIp: "10.0.0.2",
      transferType: 10,
      transportMode: 10,
      status: "completed",
      filesMeta: [{ name: "a.bin", size: 10 }],
      totalBytes: 10,
      avgSpeedBps: 100,
    };

    const [a, b] = await Promise.all([recordService.saveFromSession(session), recordService.saveFromSession(session)]);
    assert.equal(a.id, "sess_db_race_1");
    assert.equal(b.id, "sess_db_race_1");
    assert.equal(dbRows.size, 1);

    // 若归属不符则拒绝伪成功
    await assert.rejects(
      () =>
        recordService.saveFromSession({
          ...session,
          senderDeviceId: "attacker-9999",
        }),
      /归属/
    );
  });

  it("RelayController 应支持带偏移的断点续传流并拦截非归属设备", async () => {
    const redis = createFakeRedis();
    const relayHub = new RelayHub({ maxStreams: 5, pairTimeoutMs: 2000 });
    const app = {
      redis,
      relayHub,
      transferSessionStore: new TransferSessionStore({ redis }),
      config: { transfer: { relayEnabled: true } },
      utils: { deviceAuth },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    };

    const fullContent = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz");
    const resumeOffset = 10;
    const remaining = fullContent.subarray(resumeOffset);

    await app.transferSessionStore.create({
      sessionId: "sess_relay_002",
      senderDeviceId: "sender-1111",
      senderNickname: "A",
      senderIp: "10.0.0.1",
      receiverDeviceId: "receiver-2222",
      receiverNickname: "B",
      receiverIp: "10.0.0.2",
      transferType: 10,
      filesMeta: [{ name: "video.mp4", size: fullContent.length, mime: "video/mp4" }],
    });
    await app.transferSessionStore.accept("sess_relay_002", "receiver-2222");

    function makeCtx({ deviceId, params, query, headers = {}, reqStream = null }) {
      const responseHeaders = {};
      const req = reqStream || new EventEmitter();
      req.setTimeout = () => {};
      const ctx = {
        app,
        params,
        query: query || {},
        headers,
        req,
        res: { setTimeout: () => {} },
        cookies: { get: () => deviceId },
        get: (name) => headers[name.toLowerCase()] || "",
        set: (k, v) => {
          responseHeaders[k.toLowerCase()] = v;
        },
        responseHeaders,
        success: (message, data) => {
          ctx.body = { code: 200, message, data };
        },
      };
      return ctx;
    }

    const intruderCtrl = new RelayController(
      makeCtx({
        deviceId: "intruder-9999",
        params: { session_id: "sess_relay_002", file_index: "0" },
        query: { attempt: "2", offset: String(resumeOffset) },
      })
    );
    await assert.rejects(
      () => intruderCtrl.download(),
      (err) => err.httpCode === 403
    );

    const uploadReq = Readable.from([remaining]);
    uploadReq.setTimeout = () => {};
    const uploadCtx = makeCtx({
      deviceId: "sender-1111",
      params: { session_id: "sess_relay_002", file_index: "0" },
      query: { attempt: "2", offset: String(resumeOffset) },
      headers: {
        "x-file-offset": String(resumeOffset),
        "x-file-size": String(remaining.length),
      },
      reqStream: uploadReq,
    });
    const downloadCtx = makeCtx({
      deviceId: "receiver-2222",
      params: { session_id: "sess_relay_002", file_index: "0" },
      query: { attempt: "2", offset: String(resumeOffset) },
    });

    const downloadPromise = new RelayController(downloadCtx).download();
    const uploadPromise = new RelayController(uploadCtx).upload();

    await downloadPromise;
    assert.equal(downloadCtx.responseHeaders["content-length"], String(remaining.length));
    assert.equal(downloadCtx.responseHeaders["x-file-offset"], String(resumeOffset));

    const chunks = [];
    for await (const chunk of downloadCtx.body) {
      chunks.push(chunk);
    }
    await uploadPromise;

    assert.equal(Buffer.concat(chunks).toString("utf8"), remaining.toString("utf8"));
    assert.equal(relayHub.getActiveCount(), 0);
  });

  it("SignalingHub 应拒绝超 2000 文件、文本重复不二次投递、并支持心跳续期与已终态 resume_request 直接返回终态", async () => {
    const redis = createFakeRedis();
    const relayHub = new RelayHub({ maxStreams: 5, pairTimeoutMs: 5000 });
    const savedRecords = [];

    const app = {
      redis,
      relayHub,
      config: { transfer: { discoveryScope: "global" } },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      createAnonymousContext: () => ({
        model: { Device: { findByPk: async (id) => ({ id, nickname: `Nick-${id}` }) } },
        service: {
          room: { getAuthorizedRoom: async () => null, revokeMembership: async () => {} },
          record: {
            saveFromSession: async (session) => {
              savedRecords.push({ ...session });
              return session;
            },
          },
        },
      }),
    };
    app.transferSessionStore = new TransferSessionStore(app);

    const hub = new SignalingHub(app);
    await hub.initPubSub();

    const wsA = createMockWs();
    const wsB = createMockWs();
    const req = { headers: { "user-agent": "Chrome" }, socket: { remoteAddress: "192.168.1.10" } };

    await hub.onConnection(wsA, req, "dev-sender-1111");
    await hub.onConnection(wsB, req, "dev-receiver-2222");

    // 1. 超过 2000 文件：明确拒绝、不建会话、不向接收端弹框
    const files2001 = Array.from({ length: 2001 }, (_, i) => ({ name: `a${i}.txt`, size: 1 }));
    await hub.onMessage(
      "dev-sender-1111",
      JSON.stringify({
        type: "transfer:request",
        to: "dev-receiver-2222",
        sessionId: "sess_over_2001",
        transferType: 20,
        filesMeta: files2001,
      })
    );
    assert.ok(wsA.sent.some((m) => m.type === "transfer:error" && m.sessionId === "sess_over_2001"));
    assert.equal(
      wsB.sent.some((m) => m.type === "transfer:request" && m.sessionId === "sess_over_2001"),
      false
    );
    assert.equal(await app.transferSessionStore.get("sess_over_2001"), null);

    // 2. 相同 sessionId 重复发文本：只投递给接收方一次，只写一条记录
    await hub.onMessage(
      "dev-sender-1111",
      JSON.stringify({ type: "text:send", to: "dev-receiver-2222", sessionId: "txt_idem_001", text: "hello" })
    );
    await hub.onMessage(
      "dev-sender-1111",
      JSON.stringify({ type: "text:send", to: "dev-receiver-2222", sessionId: "txt_idem_001", text: "hello" })
    );
    assert.equal(wsB.sent.filter((m) => m.type === "text:send" && m.sessionId === "txt_idem_001").length, 1);

    // 3. 已完成会话收到发送方尾段 resume_request 时直接返回权威 transfer:result
    await hub.onMessage(
      "dev-sender-1111",
      JSON.stringify({
        type: "transfer:request",
        to: "dev-receiver-2222",
        sessionId: "sess_tail_done",
        transferType: 10,
        filesMeta: [{ name: "x.bin", size: 10 }],
      })
    );
    await hub.onMessage(
      "dev-receiver-2222",
      JSON.stringify({ type: "transfer:accept", to: "dev-sender-1111", sessionId: "sess_tail_done" })
    );
    await hub.onMessage("dev-sender-1111", JSON.stringify({ type: "ping", activeSessionIds: ["sess_tail_done"] }));
    await hub.onMessage(
      "dev-receiver-2222",
      JSON.stringify({
        type: "transfer:complete",
        to: "dev-sender-1111",
        sessionId: "sess_tail_done",
        transportMode: 10,
        deliveryMode: "saved",
        avgSpeedBps: 1000,
      })
    );
    wsA.sent.length = 0;
    await hub.onMessage(
      "dev-sender-1111",
      JSON.stringify({
        type: "transfer:resume_request",
        to: "dev-receiver-2222",
        sessionId: "sess_tail_done",
        generation: 2,
      })
    );
    assert.ok(wsA.sent.some((m) => m.type === "transfer:result" && m.status === "completed"));

    await hub.close();
  });

  it("第四轮-1 & 2.1：已取消会话收到合法接收方迟到 accept 时仅回传既有终态且不写新历史；广播暂停期间 welcome 后立即 ping 必回 pong", async () => {
    const redis = createFakeRedis();
    const savedRecords = [];
    let releaseBroadcast;
    const pausedBroadcast = new Promise((resolve) => {
      releaseBroadcast = resolve;
    });

    const app = {
      redis,
      relayHub: new RelayHub({ maxStreams: 5, pairTimeoutMs: 5000 }),
      config: { transfer: { discoveryScope: "global" } },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      createAnonymousContext: () => ({
        model: { Device: { findByPk: async (id) => ({ id, nickname: `Nick-${id}` }) } },
        service: {
          room: { getAuthorizedRoom: async () => null, revokeMembership: async () => {} },
          record: {
            saveFromSession: async (session) => {
              savedRecords.push({ ...session });
              return session;
            },
          },
        },
      }),
    };
    app.transferSessionStore = new TransferSessionStore(app);

    const hub = new SignalingHub(app);
    await hub.initPubSub();

    // 1. 暂停 publishPeerRefresh，验证收到 welcome 后、广播释放前立即发 ping 就能收到 pong
    const origPublish = hub.publishPeerRefresh.bind(hub);
    let pauseNextBroadcast = true;
    hub.publishPeerRefresh = async (...args) => {
      if (pauseNextBroadcast) {
        pauseNextBroadcast = false;
        await pausedBroadcast;
      }
      return origPublish(...args);
    };

    const wsA = createMockWs();
    const wsB = createMockWs();
    const wsC = createMockWs();
    const req = { headers: { "user-agent": "Chrome" }, socket: { remoteAddress: "192.168.1.10" } };

    await hub.onConnection(wsA, req, "dev-sender-r4");
    assert.ok(wsA.sent.some((m) => m.type === "welcome"));

    // 此时 pausedBroadcast 尚未释放，客户端立即发 ping 应立刻收到 pong
    wsA.emit("message", Buffer.from(JSON.stringify({ type: "ping", ts: Date.now() })));
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(wsA.sent.some((m) => m.type === "pong"));

    releaseBroadcast();
    await hub.onConnection(wsB, req, "dev-receiver-r4");
    await hub.onConnection(wsC, req, "dev-intruder-r4");

    // 2. 发送邀请 -> 发送方取消 -> 合法接收方迟到发送 transfer:accept -> 仅当前连接收到 transfer:result(cancelled)，不路由给发送方，不重复写库
    await hub.onMessage(
      "dev-sender-r4",
      JSON.stringify({
        type: "transfer:request",
        to: "dev-receiver-r4",
        sessionId: "sess_stale_inv_1",
        transferType: 10,
        filesMeta: [{ name: "doc.pdf", size: 128 }],
      })
    );
    await hub.onMessage(
      "dev-sender-r4",
      JSON.stringify({ type: "transfer:cancel", to: "dev-receiver-r4", sessionId: "sess_stale_inv_1" })
    );
    assert.equal(savedRecords.length, 1);
    wsA.sent.length = 0;
    wsB.sent.length = 0;

    // 第三方越权 accept 只能收到 error，绝不泄露 transfer:result
    await hub.onMessage(
      "dev-intruder-r4",
      JSON.stringify({ type: "transfer:accept", to: "dev-sender-r4", sessionId: "sess_stale_inv_1" })
    );
    assert.ok(wsC.sent.some((m) => m.type === "error"));
    assert.equal(
      wsC.sent.some((m) => m.type === "transfer:result"),
      false
    );

    // 合法接收方迟到 accept：只回给当前连接 wsB 既有 cancelled 终态，不触发 wsA，不新增历史
    await hub.onMessage(
      "dev-receiver-r4",
      JSON.stringify({ type: "transfer:accept", to: "dev-sender-r4", sessionId: "sess_stale_inv_1" })
    );
    assert.ok(wsB.sent.some((m) => m.type === "transfer:result" && m.status === "cancelled"));
    assert.equal(
      wsA.sent.some((m) => m.type === "transfer:accept"),
      false
    );
    assert.equal(
      wsA.sent.some((m) => m.type === "transfer:result"),
      false
    );
    assert.equal(savedRecords.length, 1);

    // 3. 发送方离线错过首次 accept 时，服务端保持 accepted；发送方重连后合法接收方重复 accept 可幂等补发通知给同一发送方，且不新增历史
    await hub.onMessage(
      "dev-sender-r4",
      JSON.stringify({
        type: "transfer:request",
        to: "dev-receiver-r4",
        sessionId: "sess_normal_acc_2",
        transferType: 10,
        filesMeta: [{ name: "ok.bin", size: 64 }],
      })
    );
    // 模拟发送方断开 WS 后，接收方点击接收
    wsA.emit("close");
    await new Promise((r) => setTimeout(r, 15));
    await hub.onMessage(
      "dev-receiver-r4",
      JSON.stringify({ type: "transfer:accept", to: "dev-sender-r4", sessionId: "sess_normal_acc_2" })
    );
    const acceptedSession = await app.transferSessionStore.get("sess_normal_acc_2");
    assert.equal(acceptedSession.status, "accepted");
    assert.equal(savedRecords.length, 1);

    // 第三方对 accepted 会话伪造重复 accept 必须被拒绝
    wsC.sent.length = 0;
    await hub.onMessage(
      "dev-intruder-r4",
      JSON.stringify({ type: "transfer:accept", to: "dev-sender-r4", sessionId: "sess_normal_acc_2" })
    );
    assert.ok(wsC.sent.some((m) => m.type === "error"));

    // 发送方重新上线，接收方复用 transfer:accept 幂等补通知同一发送方
    const wsAReconnected = createMockWs();
    await hub.onConnection(wsAReconnected, req, "dev-sender-r4");
    wsAReconnected.sent.length = 0;
    await hub.onMessage(
      "dev-receiver-r4",
      JSON.stringify({ type: "transfer:accept", to: "dev-sender-r4", sessionId: "sess_normal_acc_2" })
    );
    assert.equal(
      wsAReconnected.sent.filter((m) => m.type === "transfer:accept" && m.sessionId === "sess_normal_acc_2").length,
      1
    );
    assert.equal((await app.transferSessionStore.get("sess_normal_acc_2")).status, "accepted");
    assert.equal(savedRecords.length, 1);

    await hub.close();
  });
});
