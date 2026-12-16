# 开发计划（Development Plan）

去掉后台管理系统负担后，整个项目只有 **1 个轻量 Egg API + 1 个响应式 Vue 3 前端**，总工期约 **1.5 ~ 2 周**即可做出一个内网极速、颜值在线、PC 和手机都顺手的 P2P 传输助手。

---

## 1. 里程碑总览

| 阶段 | 目标 | 核心交付物 | 预计周期 |
| :--- | :--- | :--- | :--- |
| **M0** | 极简脚手架与 3 张表初始化 | `lan-transfer-api` + `lan-transfer-web` 基础工程、MySQL 迁移、Redis 连通 | 1 天 |
| **M1** | 局域网发现 + P2P 传输 MVP | 设备自动发现雷达、WebSocket 信令、WebRTC DataChannel 单/多文件直连传输 | 2~3 天 |
| **M2** | 大视频零 OOM + 媒体/剪贴板 + 流式中继 | 背压调优、FS Access / OPFS 分级落盘、图片/视频预览、文件夹拖拽、`Ctrl+V` 贴图、中继自动降级 | 3~4 天 |
| **M3** | 扫码房间 + 移动端适配 + 断点续传 + Docker 上线 | 6 位房间码与二维码、手机浏览器响应式优化、暂停/断点续传、历史抽屉、Docker Compose 部署 | 2~3 天 |

---

## 2. 分阶段任务拆解与验收标准

### M0：极简脚手架与数据库初始化
- [ ] **M0.1 后端初始化（`lan-transfer-api`）**
  - 按你熟悉的 Egg.js 3 风格搭建轻量骨架（`egg-router-plus`、`egg-validate`、`egg-sequelize`、`egg-redis`、`ws`、`eslint`、`prettier`），保留统一响应 `ctx.success`、错误处理、参数归一化与 `config/environment.js`。
  - 创建 `app/enum/transfer.js`、`app/utils/transfer_path.js`（路径防穿越清洗 + 单元测试）。
  - 创建 3 张表（`t_transfer_device`、`t_transfer_room`、`t_transfer_record`）的 `schema`、`model` 与 `database/migrations/` 迁移脚本。
- [ ] **M0.2 前端初始化（`lan-transfer-web`）**
  - 初始化 Vue 3 + Vite + Pinia + Axios + Element Plus + Tailwind CSS（配置 `/api` 与 `/ws/transfer` 开发代理、ESLint + Prettier）。

**M0 验收标准**：`GET /api/health` 返回 200，MySQL 3 张表迁移成功，Redis 连通，两端 `npm run lint` 退出码 0。

---

### M1：局域网自动发现 + WebRTC P2P 基础传输（MVP）
- [ ] **M1.1 WebSocket 信令与 Redis 在线雷达**
  - 实现 `app/lib/signaling_hub.js`：挂载 `/ws/transfer`，管理设备上下线、60s 心跳 TTL、同网段/全局在线列表广播及 Redis Pub/Sub 跨 Worker 信令转发。
  - 实现 `device` 路由（设备登记、改昵称、获取 ICE 配置）与 `record` 路由（保存/查询本机最近传输记录）。
- [ ] **M1.2 前端核心工作台与 P2P 引擎**
  - 在 `src/utils/transfer/` 实现信令客户端（自动重连）、14 字节二进制帧编解码 + CRC32、`PeerSession`（`ctrl` + `data` 双通道）。
  - 实现 `src/views/transfer/index.vue`：顶部本机昵称修改 + 中央局域网在线设备卡片 + 点击/拖拽文件发送 + 接收确认弹窗 + 实时速度（MB/s）与进度条。

**M1 验收标准**：局域网两台设备打开网页自动互相看到，拖一个 100MB 文件直传成功且校验无损，服务端不经过文件流量。

---

### M2：大视频零 OOM、富媒体体验与跨 VLAN 流式中继
- [ ] **M2.1 高吞吐背压与三级流式落盘**
  - 实现 `bufferedAmount`（1MB / 4MB 水位）背压控制与动态分片（64KB~256KB）。
  - 实现 `file_writer.js`：HTTPS 桌面首选 `File System Access API` 直写硬盘 → 次选 `OPFS` → `< 200MB` 小文件 `Blob` 兜底（HTTP 非安全上下文自动提示）。
- [ ] **M2.2 图片/视频预览、文件夹拖拽与剪贴板秒传**
  - 本地生成图片缩略图（< 15KB）与视频时长/分辨率/首帧海报，接收确认前直观预览。
  - 支持 PC 端拖拽整个文件夹（保留目录层级）及 `Ctrl+V` 直接粘贴截图/文本发送，接收端一键复制或大图查看。
- [ ] **M2.3 Egg 零落盘 HTTP 流式中继（自动降级）**
  - 实现 `app/lib/relay_hub.js` 与 `app/router/relay.js`（内存 `PassThrough` 管道、并发上限、30 秒超时清理，零磁盘写入）。
  - 前端 WebRTC 建连 5 秒超时自动无缝切换中继，并在传输卡片明确显示通道徽章（`⚡ P2P 局域网直连` / `🔄 流式中继`）。

**M2 验收标准**：
- 实测局域网直传 `2GB+` 视频不崩、浏览器内存 `< 150MB`、速度达到千兆内网预期（40~100+ MB/s）。
- 人工禁 UDP 模拟跨 VLAN 防火墙后，5 秒内自动切流式中继并顺利完成，服务器磁盘零残留。

---

### M3：扫码跨网段房间、手机响应式适配、断点续传与 Docker 上线
- [ ] **M3.1 6 位房间码与扫码互传**
  - 实现 `room` 路由（创建 6 位房间码、可选口令、加入/退出房间、Redis 实时成员同步）。
  - 前端集成 `qrcode` 本地渲染房间二维码，手机连公司 Wi-Fi 扫码即刻与 PC 配对互传。
- [ ] **M3.2 手机浏览器响应式体验打磨**
  - 优化小屏触控排版：底部固定选图/选视频/发文本入口、支持手机相册多选原图视频极速发 PC、传输中防息屏提示（Wake Lock API）。
- [ ] **M3.3 暂停/恢复、断点续传与历史抽屉**
  - 支持传输中暂停/继续/取消及断线重连 `resume-from` 断点续传。
  - 侧边抽屉查看本机最近发送/接收历史记录（来源 `t_transfer_record`），后端添加每日自动清理过期房间/记录的 `app/schedule/cleanup.js`。
- [ ] **M3.4 容器化与内网 HTTPS 部署**
  - 编写 `lan-transfer-api/Dockerfile`、`lan-transfer-web/Dockerfile`、`default.conf`（含 `/ws/transfer` 和无缓冲 `/api/relay/`）、根目录 `docker-compose.yml`（含可选 `coturn` profile）及一键内网 HTTPS 证书说明。
  - 执行两端 `npm run lint`、API `npm test` 与前端 `npm run build` 完整验收。

**M3 验收标准**：`docker compose up -d` 一键启动，PC 传手机/手机扫码传 PC/跨 VLAN 降级/大视频传输全链路畅通。

---

## 3. 内网常见坑点与规避

| 坑点 | 应对方式 |
| :--- | :--- |
| **内网 HTTP 下浏览器禁用 `File System Access API`** | 提供内网 `mkcert` / 企业 CA 的 Nginx HTTPS 配置模板；HTTP 下自动提示并对超大视频建议切流式中继走浏览器原生下载 |
| **Nginx 默认缓冲请求体导致中继落盘** | `default.conf` 中对 `/api/relay/` 显式配置 `proxy_request_buffering off; proxy_buffering off; client_max_body_size 0;` |
| **Egg 多 Worker 下流式中继找不到另一端** | 生产默认 `egg-scripts start --workers=1`（P2P 不经过服务端，单进程足够）；若开多 Worker，Nginx 按 `session_id` 一致性哈希 |
| **跨 VLAN 下 mDNS `.local` 候选不可达** | 5 秒超时自动切换零落盘流式中继兜底，同时 `docker-compose.yml` 预留可选内网 `coturn` 配置 |
