# lan-transfer · 内网极速点对点传输助手

轻量、免登录、打开即用的内网 Web 极速点对点传输工具（支持文件、多 GB 高清视频、原图、整个文件夹、截图/文本秒传）。

- **后端 (`lan-transfer-api`)**：Egg.js 3 + Sequelize 6 + MySQL 8 + Redis 7 + `ws`
- **前端 (`lan-transfer-web`)**：Vue 3 + Vite + Pinia + Element Plus + Tailwind CSS（PC 与手机浏览器响应式合一）
- **文档与版本**：[架构设计](docs/architecture.md) · [数据库设计](docs/database.md) · [开发计划](docs/development-plan.md) · [更新日志](CHANGELOG.md) · [MIT License](LICENSE)

## 本地快速启动

### 1. 准备配置与依赖服务
```bash
cp lan-transfer-api/.env.example lan-transfer-api/.env
# 编辑 lan-transfer-api/.env 填写 MySQL / Redis / TRANSFER_APP_KEYS

# 若本地未安装 MySQL / Redis，可直接用 Compose 启动依赖
docker compose --env-file lan-transfer-api/.env up -d mysql redis
```

### 2. 初始化数据库并启动后端
```bash
cd lan-transfer-api
npm ci
npm run db:migrate
npm run dev
```

### 3. 启动前端
```bash
cd lan-transfer-web
npm ci
npm run dev
```

访问 `http://<本机内网IP>:3001` 即可和局域网内同事电脑、手机互传文件。

## Docker 部署与三种入口模式

> **安全边界**：`api` 端口（`7001`）仅绑定 `127.0.0.1:7001`，禁止直接暴露给普通浏览器，所有外部流量必须经过受信任的 Nginx 入口，由入口覆盖 `Host`、`X-Forwarded-Host` 和 `X-Forwarded-Proto` 头，确保 Egg 的同源校验与签名 Cookie 策略生效。

### 模式 1：默认 Docker HTTP 入口（`default.conf`，直连 `:8080`）

适用于内网测试或暂未配置 TLS 的环境：

```bash
docker compose --env-file lan-transfer-api/.env up -d mysql redis
docker compose --env-file lan-transfer-api/.env --profile app build api
docker compose --env-file lan-transfer-api/.env --profile app run --rm api npm run db:migrate
docker compose --env-file lan-transfer-api/.env --profile app up -d --build
```

部署后通过 `http://<服务器内网IP>:8080` 访问（`default.conf` 会自动将外部协议设为 `http` 并保留 `:8080` 端口）。

### 模式 2：容器直出 HTTPS 入口（`default.ssl.conf` + `docker-compose.server.yml`）

适用于由应用主机直接承载内网 HTTPS 证书（完整解锁 File System Access API 大文件直写硬盘）：

```bash
# 将证书放到 ./ssl/server.crt 与 ./ssl/server.key 后启动
docker compose -f docker-compose.server.yml up -d --build
```

HTTP `:80` / `:8080` 会自动 301 跳转至 HTTPS `:443`，容器内 `default.ssl.conf` 终止 TLS 并向后端传递 `X-Forwarded-Proto: https`。

### 模式 3：企业前置 HTTPS 代理双层部署（`default.proxy-https.conf`）

适用于公司统一由外层企业 Nginx / F5 / Ingress 终止 TLS，再通过内网 HTTP 转发到本容器的场景：

1. **首次部署：准备环境配置、建库迁移并启动内层应用**（使用同一份 `lan-transfer-api/.env`；已有部署沿用原数据卷，跳过第 4 步迁移或仅在版本升级时执行）：

```bash
# 1) 准备配置（确认目标库 TRANSFER_DB_NAME、MySQL/Redis 凭据与稳定的 TRANSFER_APP_KEYS）
cp lan-transfer-api/.env.example lan-transfer-api/.env

# 2) 启动并等待 MySQL / Redis 就绪
docker compose --env-file lan-transfer-api/.env up -d mysql redis

# 3) 构建 API 镜像
docker compose --env-file lan-transfer-api/.env --profile app build api

# 4) 对目标库执行首次结构迁移（建表）
docker compose --env-file lan-transfer-api/.env --profile app run --rm api npm run db:migrate

# 5) 仅对企业前置代理可达的本机回环/专网地址启动应用，挂载专用 proxy-https 配置
TRANSFER_WEB_BIND_HOST=127.0.0.1 \
TRANSFER_WEB_PORT=8080 \
TRANSFER_WEB_NGINX_CONF=./lan-transfer-web/default.proxy-https.conf \
docker compose --env-file lan-transfer-api/.env --profile app up -d --build
```

2. **外层企业 Nginx 配置示例**（三段路径保持一致的外部 Host/Proto，中继路径务必关闭请求与响应缓冲）：

```nginx
server {
    listen 443 ssl;
    server_name transfer.corp.local;
    tcp_nodelay on;

    ssl_certificate /etc/nginx/ssl/corp.crt;
    ssl_certificate_key /etc/nginx/ssl/corp.key;

    location /api/ {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
    }

    location ^~ /api/relay/ {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_request_buffering off;
        proxy_buffering off;
        client_body_buffer_size 1m;
        client_max_body_size 0;
        proxy_read_timeout 7200s;
        proxy_send_timeout 7200s;
    }

    location /ws/transfer {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_read_timeout 3600s;
    }

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Forwarded-Proto https;
    }
}
```

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
