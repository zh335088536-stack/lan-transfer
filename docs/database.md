# 数据库设计（Database Design）

遵循你熟悉的 **MySQL 8 + Sequelize 6 (`egg-sequelize`) + Redis 7** 方案，但因为不做后台管理平台，**整库精简为 3 张核心业务表**（不引入用户、角色、菜单、组织、字典、定时任务等系统表），开箱即用、维护成本极低。

表命名与字段约定沿用原规范：`t_transfer_<name>`、`snake_case`、`freezeTableName: true`、`create_time` / `update_time`，字段定义放在 `app/schema/` 供 Model 与 Migration 复用。

---

## 1. 存储分层（Redis 热状态 + MySQL 轻持久化）

### 1.1 Redis（实时热状态，不写 MySQL）
| Redis Key | 类型 | TTL | 用途 |
| :--- | :--- | :--- | :--- |
| `lan:presence:device:{device_id}` | Hash | `60s`（心跳续期） | 在线设备昵称、系统、浏览器、内网 IP、所属 Egg Worker ID |
| `lan:presence:subnet:{subnet_key}` | Set | 动态维护 | 同 `/24` 网段在线 `device_id` 集合 |
| `lan:presence:global` | Set | 动态维护 | 全公司大厅在线 `device_id` 集合 |
| `lan:room:{code}:members` | Set | 同房间有效期 | 6 位房间码的实时在线成员 `device_id` |
| `lan:ws:worker:{worker_id}` | Pub/Sub | — | Egg 多 Worker 间点对点信令精准投递 |

### 1.2 MySQL（3 张轻量业务表）
- `t_transfer_device`：持久化设备昵称与基础档案（同事改名后刷新浏览器不丢失）。
- `t_transfer_room`：6 位配对房间码与有效期管理（支持跨 VLAN / 手机扫码入房）。
- `t_transfer_record`：简洁的传输历史记录（供页面侧边抽屉查看“我发过/收过哪些文件”及排查 P2P/中继命中率）。

---

## 2. 实体关系图（ER Diagram）

```mermaid
erDiagram
    t_transfer_device ||--o{ t_transfer_room : "creates"
    t_transfer_device ||--o{ t_transfer_record : "sends / receives"
    t_transfer_room ||--o{ t_transfer_record : "optional room"

    t_transfer_device {
        char36 id PK "UUID v4 (浏览器 localStorage 持久化)"
        varchar64 nickname "用户可自定义的设备昵称"
        int device_type "10=PC 20=手机 30=平板 90=未知"
        varchar64 os_name "Windows|macOS|Linux|iOS|Android"
        varchar64 browser_name "Chrome|Edge|Safari|Firefox"
        varchar64 last_ip "最近上线内网 IP"
        varchar64 subnet_key "网段分组键 (如 192.168.1)"
        datetime last_seen_time "最近活跃时间"
        datetime create_time "创建时间"
        datetime update_time "更新时间"
    }

    t_transfer_room {
        char36 id PK "UUID v4"
        varchar16 code UK "6位房间配对码 (唯一)"
        char36 creator_device_id "创建设备 ID"
        varchar64 room_name "房间名称 (可选)"
        varchar128 pin_hash "可选房间访问口令哈希"
        int status "10=活跃 20=已关闭 30=已过期"
        datetime expire_time "过期时间 (默认 24 小时)"
        datetime create_time "创建时间"
        datetime update_time "更新时间"
    }

    t_transfer_record {
        char36 id PK "会话 ID (UUID v4)"
        char36 room_id "关联房间 ID (可空)"
        char36 sender_device_id "发送设备 ID"
        varchar64 sender_nickname "发送方昵称快照"
        varchar64 sender_ip "发送方 IP 快照"
        char36 receiver_device_id "接收设备 ID"
        varchar64 receiver_nickname "接收方昵称快照"
        varchar64 receiver_ip "接收方 IP 快照"
        int transfer_type "10=文件 20=文件夹 30=图片视频 40=文本"
        int transport_mode "10=P2P直连 20=流式中继"
        int status "10=传输中 20=已完成 30=失败 40=取消 50=拒绝"
        int file_count "文件总数"
        bigint total_bytes "总字节数"
        bigint avg_speed_bps "平均速率 (B/s)"
        json file_list "文件清单 JSON [{name,path,size,mime}]"
        varchar255 error_message "失败原因 (可空)"
        datetime create_time "创建时间"
        datetime update_time "更新时间"
    }
```

---

## 3. 业务枚举（`app/enum/transfer.js`）

继续沿用你熟悉的 `10 / 20 / 30...` 整数枚举风格：

```js
"use strict";

module.exports = {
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
};
```

---

## 4. MySQL 表结构定义（对应 `app/schema/*.js`）

### 4.1 `t_transfer_device`（设备档案表）
```sql
CREATE TABLE `t_transfer_device` (
  `id` CHAR(36) NOT NULL COMMENT '设备唯一标识 (UUID v4)',
  `nickname` VARCHAR(64) NOT NULL COMMENT '设备显示昵称',
  `device_type` INT NOT NULL DEFAULT 10 COMMENT '10=PC 20=手机 30=平板 90=未知',
  `os_name` VARCHAR(64) NOT NULL DEFAULT 'unknown' COMMENT '操作系统',
  `browser_name` VARCHAR(64) NOT NULL DEFAULT 'unknown' COMMENT '浏览器',
  `last_ip` VARCHAR(64) NOT NULL COMMENT '最近上线内网 IP',
  `subnet_key` VARCHAR(64) NOT NULL COMMENT '网段分组键 (如 192.168.1)',
  `last_seen_time` DATETIME NOT NULL COMMENT '最近上线时间',
  `create_time` DATETIME NOT NULL,
  `update_time` DATETIME NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_device_subnet_seen` (`subnet_key`, `last_seen_time`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='内网设备档案表';
```

### 4.2 `t_transfer_room`（跨网段/扫码配对房间表）
```sql
CREATE TABLE `t_transfer_room` (
  `id` CHAR(36) NOT NULL COMMENT '房间 ID',
  `code` VARCHAR(16) NOT NULL COMMENT '6位房间配对码',
  `creator_device_id` CHAR(36) NOT NULL COMMENT '创建设备 ID',
  `room_name` VARCHAR(64) DEFAULT NULL COMMENT '房间名称',
  `pin_hash` VARCHAR(128) DEFAULT NULL COMMENT '可选访问口令哈希',
  `status` INT NOT NULL DEFAULT 10 COMMENT '10=活跃 20=已关闭 30=已过期',
  `expire_time` DATETIME NOT NULL COMMENT '过期时间',
  `create_time` DATETIME NOT NULL,
  `update_time` DATETIME NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_room_code` (`code`),
  KEY `idx_room_status_expire` (`status`, `expire_time`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='配对传输房间表';
```

### 4.3 `t_transfer_record`（传输历史记录表）
使用 MySQL 8 原生 `JSON` 字段 `file_list` 存本次传输的文件摘要（文件名、相对路径、大小、MIME），免去主从多表联查与复杂事务，读写一次完成：

```sql
CREATE TABLE `t_transfer_record` (
  `id` CHAR(36) NOT NULL COMMENT '传输会话 ID (UUID v4)',
  `room_id` CHAR(36) DEFAULT NULL COMMENT '关联房间 ID (可空)',
  `sender_device_id` CHAR(36) NOT NULL COMMENT '发送设备 ID',
  `sender_nickname` VARCHAR(64) NOT NULL COMMENT '发送方昵称快照',
  `sender_ip` VARCHAR(64) NOT NULL COMMENT '发送方 IP 快照',
  `receiver_device_id` CHAR(36) NOT NULL COMMENT '接收设备 ID',
  `receiver_nickname` VARCHAR(64) NOT NULL COMMENT '接收方昵称快照',
  `receiver_ip` VARCHAR(64) NOT NULL COMMENT '接收方 IP 快照',
  `transfer_type` INT NOT NULL DEFAULT 10 COMMENT '10=文件 20=文件夹 30=图片视频 40=文本',
  `transport_mode` INT NOT NULL DEFAULT 10 COMMENT '10=P2P直连 20=流式中继',
  `status` INT NOT NULL DEFAULT 10 COMMENT '10=传输中 20=已完成 30=失败 40=取消 50=拒绝',
  `file_count` INT NOT NULL DEFAULT 1 COMMENT '文件数量',
  `total_bytes` BIGINT NOT NULL DEFAULT 0 COMMENT '总字节数',
  `avg_speed_bps` BIGINT NOT NULL DEFAULT 0 COMMENT '平均传输速率 (B/s)',
  `file_list` JSON NOT NULL COMMENT '文件清单摘要 [{name, relative_path, size, mime}]',
  `error_message` VARCHAR(255) DEFAULT NULL COMMENT '失败说明',
  `create_time` DATETIME NOT NULL,
  `update_time` DATETIME NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_record_sender_create` (`sender_device_id`, `create_time`),
  KEY `idx_record_receiver_create` (`receiver_device_id`, `create_time`),
  KEY `idx_record_create` (`create_time`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='传输历史记录表';
```

---

## 5. 数据维护策略

- **自动清理过期记录**：在 `lan-transfer-api` 内置一个极简 Egg 定时任务（`app/schedule/cleanup.js`，每天凌晨执行一次），自动将已过期房间标记为 `30=已过期`，并按环境变量 `TRANSFER_RECORD_RETENTION_DAYS`（默认 `30` 天）清理老旧传输历史。
- **不存文件内容**：MySQL 仅记录极少量的传输元数据，任何视频、图片、文件实体均不落盘服务器。
