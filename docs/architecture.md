# 系统架构设计（Architecture Design）

`lan-transfer` 是一款**轻量、免登录、打开即用**的公司内网 Web 极速点对点（P2P）文件、视频、图片与文本传输助手。沿用团队熟悉的 **Egg.js 3 + MySQL 8 + Redis 7 + Vue 3 (Element Plus + Tailwind)** 技术栈，彻底去掉后台管理系统复杂度，只做极致好用的内网传输体验。

---

## 1. 核心定位与设计目标

| 维度 | 设计方案 |
| :--- | :--- |
| **使用门槛** | **免登录，打开网址即传**：浏览器自动生成持久化设备 ID 与昵称（随时一键改名，如“前端-小王 Mac”） |
| **端形态** | **单套响应式 Vue 3 网页**：PC 浏览器打开是极速工作台，手机连公司 Wi-Fi 扫码/打开同一网址自适应移动版 |
| **传输速度** | 同网段千兆局域网 **WebRTC DataChannel** 直连，目标 `40 ~ 100+ MB/s`，文件数据完全不经过服务端 |
| **大视频能力** | 支持 `10GB+` 高清视频流式收发，接收端直写硬盘/OPFS，浏览器内存恒定 `< 150MB`（不 OOM） |
| **跨网段兜底** | 跨 VLAN / 防火墙拦截 UDP 导致 P2P 5 秒未连通时，自动无缝切换至 Egg **零落盘内存流式中继** |
| **纯内网离线** | 零公网 CDN、零公网 STUN，完全离线内网可用（可选接企业内网 `coturn`） |

---

## 2. 总体系统架构

```mermaid
flowchart TB
    subgraph Clients["公司内网浏览器 (PC / 手机访问同一套响应式 Vue 3 页面)"]
        subgraph Sender["发送端"]
            S_UI["Vue 3 工作台<br/>雷达 / 房间扫码 / 拖拽文件夹 / Ctrl+V 贴图"]
            S_Engine["WebRTC 引擎<br/>File.slice 分片 + CRC32 + 背压"]
            S_UI --> S_Engine
        end

        subgraph Receiver["接收端"]
            R_Engine["WebRTC 引擎<br/>校验 + 断点续传 + 分级流式落盘"]
            R_Disk["1. File System Access API<br/>2. OPFS<br/>3. 小文件 Blob 兜底"]
            R_UI["Vue 3 工作台<br/>接收弹窗 / 图片视频预览 / 一键复制"]
            R_Engine --> R_Disk
            R_Engine --> R_UI
        end
    end

    Nginx["Nginx (推荐内网 HTTPS)<br/>静态资源 + /api + /ws/transfer + /api/transfer/relay(无缓冲)"]

    subgraph API["lan-transfer-api (Egg.js 3)"]
        REST["REST Controller & Service<br/>device / room / record / config"]
        WSHub["app/lib/signaling_hub.js<br/>ws 信令与在线雷达"]
        RelayHub["app/lib/relay_hub.js<br/>零落盘 PassThrough 流式中继"]
    end

    Redis[("Redis 7 (热状态)<br/>在线设备 / 心跳 TTL / 房间成员 / WS PubSub")]
    MySQL[("MySQL 8 (轻冷数据)<br/>设备昵称 / 房间 / 传输历史记录")]
    COTURN["可选内网 coturn (仅跨 VLAN 需要)"]

    S_Engine <==>|"⚡ P2P 局域网直连 (UDP/SCTP, DTLS 加密, 不经过服务端)"| R_Engine
    Sender <-->|"HTTP / WS 信令"| Nginx
    Receiver <-->|"HTTP / WS 信令"| Nginx
    Nginx --> REST
    Nginx -->|Upgrade| WSHub
    Nginx -.->|"P2P 超时降级流式中继"| RelayHub

    REST --> MySQL
    REST --> Redis
    WSHub --> Redis
    S_Engine -.->|可选| COTURN
    R_Engine -.->|可选| COTURN
```

---

## 3. 精简目录结构

只有 2 个子目录，结构直观、一眼看懂：

```text
lan-transfer/
├── AGENTS.md                       # 开发约定与 P2P 红线
├── docker-compose.yml              # MySQL 8 + Redis 7 + API + Web (+ 可选 coturn)
├── docs/
│   ├── architecture.md             # 本文档
│   ├── database.md                 # 3 张核心表设计
│   └── development-plan.md         # 精简开发计划
├── lan-transfer-api/            # Egg.js 3 后端（端口 7001）
│   ├── app/
│   │   ├── router/                 # device.js, room.js, record.js, relay.js, health.js
│   │   ├── controller/             # 参数校验与响应
│   │   ├── service/                # 设备、房间、传输记录业务
│   │   ├── schema/                 # 表字段定义（Model 与 Migration 复用）
│   │   ├── model/                  # Sequelize Model（3 张表）
│   │   ├── enum/transfer.js        # 整数枚举（10/20/30...）与 Redis Key
│   │   ├── lib/
│   │   │   ├── signaling_hub.js    # ws 信令服务 + Redis Pub/Sub
│   │   │   └── relay_hub.js        # 零落盘 PassThrough 流式中继
│   │   ├── middleware/             # 统一错误处理、参数归一化
│   │   └── utils/transfer_path.js  # 文件名与路径安全清洗
│   ├── config/                     # config.default.js, environment.js, plugin.js
│   ├── database/migrations/        # Sequelize 迁移脚本
│   └── app.js                      # 挂载 ws 服务与优雅关闭
└── lan-transfer-web/            # Vue 3 + Element Plus + Tailwind（开发 3001 / 生产 8080）
    └── src/
        ├── request/
        │   ├── http.js             # Axios 封装
        │   └── api/                # device/, room/, record/, relay/
        ├── utils/transfer/
        │   ├── signaling.js        # WebSocket 客户端 + 自动重连 + 心跳
        │   ├── protocol.js         # 14B 二进制帧封装/解析 + CRC32 + 路径消毒
        │   ├── peer_session.js     # WebRTC DataChannel 双通道 + 背压 + 5s 降级调度
        │   ├── file_writer.js      # 三级流式落盘（FS Access / OPFS / Blob）
        │   └── media_preview.js    # 图片缩略图 & 视频首帧/时长提取
        ├── store/transfer.js       # 本机信息、在线设备、房间、活跃传输队列
        └── views/transfer/
            ├── index.vue           # 响应式传输主工作台（核心单页）
            └── components/         # 设备雷达卡片、拖拽/剪贴板区、传输队列、接收弹窗、历史抽屉、扫码房间弹窗
```

---

## 4. 核心机制设计

### 4.1 免登录设备发现与三种连接方式

1. **自动身份与改名**：浏览器首次打开自动生成 `device_id`（UUID v4 存 `localStorage`）与默认可读昵称（如 `Win11-Chrome-3829`），顶部一键可改为真实姓名/工位名，同步更新 `t_transfer_device` 与 Redis。
2. **局域网设备雷达（自动发现）**：
   - 建立 `/ws/transfer?device_id=xxx` 连接后，服务端解析真实内网 IP，将设备写入 Redis（TTL 60 秒，前端每 25 秒心跳续期）：
     - `lan:presence:device:{device_id}`（Hash：nickname、device_type、os_name、browser_name、ip、subnet_key、worker_id）
     - `lan:presence:subnet:{subnet_key}`（同 `/24` 网段在线集合）与 `lan:presence:global`（全公司大厅集合，通过 `TRANSFER_DISCOVERY_SCOPE=subnet|global` 配置）
   - 同事打开网页即可在主界面看到在线设备卡片，点击设备或直接把文件拖到卡片上即可发送。
3. **6 位房间码 + 扫码互传（跨 VLAN / PC ↔ 手机）**：
   - 任意一方点击“跨网段/手机扫码”生成 6 位房间码与本地二维码（前端 `qrcode` 渲染，不走公网）。
   - 手机连公司 Wi-Fi 扫一扫或同事输入 6 位码，自动加入同一 `lan:room:{code}:members`，无视网段隔离即可直接互传。

### 4.2 WebRTC P2P 极速传输引擎

```mermaid
sequenceDiagram
    participant S as 发送端
    participant API as Egg 信令服务 (ws + Redis)
    participant R as 接收端

    S->>API: WS transfer:request (sessionId, filesMeta[], thumbnails[])
    API->>R: WS transfer:incoming (fromDevice, filesMeta[], thumbnails[])
    R->>API: WS transfer:accept (sessionId)
    API->>S: WS transfer:accepted (sessionId)

    S->>S: 创建 RTCPeerConnection + DataChannel("ctrl" & "data")
    S->>API: WS rtc:offer / rtc:ice
    API->>R: 转发 offer / ice
    R->>API: WS rtc:answer / rtc:ice
    API->>S: 转发 answer / ice

    Note over S,R: 5 秒内未连通则自动切换至 HTTP 零落盘流式中继
    S==>>R: DataChannel("data") 14B 帧头 + 64KB~256KB 分片直传
    R-->>S: DataChannel("ctrl") file-ack / resume-from / pause / cancel
    S->>API: POST /api/record/save (写入简洁传输历史)
```

- **双通道防阻塞**：`ctrl` 通道传 JSON 控制指令（暂停、恢复、取消、断点续传、文本消息），`data` 通道专传二进制文件分片。
- **14 字节紧凑帧头（Big-Endian）**：
  ```text
   0      2          6          10         14
  +------+----------+----------+----------+------------------------+
  |fileId|chunkIndex|payloadLen|  crc32   |     payload bytes      |
  |uint16|  uint32  |  uint32  |  uint32  |   (64KB ~ 256KB)       |
  +------+----------+----------+----------+------------------------+
  ```
- **背压控速**：`bufferedAmountLowThreshold = 1MB`，高水位 `4MB`。达到高水位暂停 `File.slice` 读取，等待 `onbufferedamountlow` 触发恢复，既跑满千兆网卡又绝不爆内存/断连。
- **断点续传**：网络抖动重连后，接收端发 `resume-from { fileId, chunkIndex }`，发送端直接从断点偏移续传。

### 4.3 多 GB 视频零 OOM 分级落盘

| 优先级 | 落盘方案 | 适用环境 | 内存占用 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1** | **File System Access API**（`showSaveFilePicker` / `showDirectoryPicker`） | HTTPS 下 PC Chrome / Edge | `< 20MB` | 接收前选好目录，分片直写本地磁盘，文件夹原样还原 |
| **Tier 2** | **OPFS**（浏览器私有沙箱文件系统） | HTTPS 下现代桌面/移动端 | `< 50MB` | 流式写盘，传完触发下载并自动清理 |
| **Tier 3** | **内存 `Blob`** | 非 HTTPS HTTP 内网 / 旧浏览器 | `≈ 文件大小` | 仅限 `< 200MB` 小文件；大文件在 HTTP 环境下提示启用 HTTPS 或切流式中继直下 |

### 4.4 自动降级：零落盘 HTTP 流式中继

当公司不同楼层/跨 VLAN 阻断 UDP 时，5 秒超时自动无缝切换为中继模式，**数据全在内存流式管道中转发，服务器不写任何磁盘文件**：

- 发送端：`POST /api/relay/:session_id/:file_index/upload`（`application/octet-stream` 流式上行）
- 接收端：`GET /api/relay/:session_id/:file_index/download`（流式下行，带 `Content-Length` 与原文件名）
- `app/lib/relay_hub.js`：维护 `Map<key, PassThrough>`，设置 `highWaterMark: 256KB` 实现端到端背压，30 秒无人对接自动销毁，限制最大并发流（`TRANSFER_RELAY_MAX_STREAMS=20`）。
- **部署提示**：中继管道在单进程内存中配对，内网使用推荐 `egg-scripts start --workers=1`（P2P 不经过服务端，单进程足够支撑数千同事在线）；如多 Worker 部署，Nginx 对 `/api/relay/` 按 `session_id` 做一致性哈希。

### 4.5 实用体验细节（图片 / 视频 / 文件夹 / 剪贴板）

- **发送前预览**：本地 `<canvas>` / `<video>` 生成 `< 15KB` 图片缩略图及视频时长/分辨率/首帧，接收弹窗一目了然。
- **拖拽文件夹**：PC 端通过 `webkitGetAsEntry()` 递归解析目录树并保留相对路径，接收端按原目录还原。
- **剪贴板秒传**：任意页面 `Ctrl+V` 直接把微信截图、代码片段或局域网链接发给选中同事，接收端一键复制或大图预览。

---

## 5. Nginx 代理与内网 HTTPS

`lan-transfer-web` 的 `default.conf` 同时承载前端静态页面、API 代理、WebSocket 代理与无缓冲流式中继代理：

```nginx
# 普通 API
location /api/ {
    rewrite ^/api/(.*)$ /$1 break;
    proxy_pass http://api:7001;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}

# WebSocket 信令
location /ws/transfer {
    proxy_pass http://api:7001;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_read_timeout 3600s;
}

# 零落盘流式中继（必须关闭缓冲，避免 Nginx 落盘临时文件）
location ^~ /api/relay/ {
    rewrite ^/api/(.*)$ /$1 break;
    proxy_pass http://api:7001;
    proxy_http_version 1.1;
    proxy_request_buffering off;
    proxy_buffering off;
    client_max_body_size 0;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
}
```

- **推荐配置内网 HTTPS**（公司内网 CA 或 `mkcert` 自签证书），可完整开启 `File System Access API` 硬盘直写大视频与剪贴板能力；若仅用 HTTP 访问，前端自动检测 `window.isSecureContext` 并平滑降级。
