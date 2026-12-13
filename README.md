Since this website is mainly aimed at Chinese users, only Chinese is used in this repository. Thank you for your interest in this project.

# ETC-main（ETO-Chat 后端）

ETC-main 是 ETO-Chat 的后端，fork 自十字街聊天室的后端 [CrosSt-Chat/CSC-main](https://github.com/CrosSt-Chat/CSC-main)；十字街的整体使用逻辑与协议血统来自 [hack-chat/main](https://github.com/hack-chat/main/)。配套前端是 [thepiationesl/ETC-client](https://github.com/thepiationesl/ETC-client)，本仓库只包含后端：一个基于 Hazel Core 的极简 WebSocket 聊天服务器，唯一运行时依赖是 [`ws`](https://www.npmjs.com/package/ws)。

用户可以在聊天室内创建、加入频道，使用 Markdown、LaTeX 等丰富聊天体验（渲染由前端负责，后端只转发消息）。

> **协议说明**：后端本身只提供明文 `ws://`。生产环境必须在前面加一层反向代理对外提供 `wss://`（见下文 Nginx 示例），不要把后端端口直接暴露到公网。

## 快速开始

### 环境要求

- [Node.js](https://nodejs.org/) **24 或更高版本**（仓库 `.nvmrc` 固定为 24；唯一依赖 `ws` 下限为 `^8.23.2`，高于 CVE-2024-37890 修复版 8.17.1）。

### 安装

```bash
git clone https://github.com/thepiationesl/ETC-main.git
cd ETC-main
npm ci
```

### 首次配置（必做）

服务器带有 root 口令与四把 salt（trip/auth/client/bot）。**出于安全原因，只要任一密钥仍是模板默认值或为空，服务器会拒绝启动并以非零码退出**——这是有意为之，不是 bug。首次部署必须先把密钥换成自己的随机值，有两种方式，任选其一（也可以混用，环境变量优先）：

**方式一：配置文件**

```bash
cp config/config.example.json config/config.json
```

然后编辑 `config/config.json`，把 `rootPasscode` 与 `salts` 下的四把 salt 全部换成随机值。生成随机值可以用：

```bash
openssl rand -hex 32
# 或（在仓库目录外、或带 --input-type=commonjs 时）
node --input-type=commonjs -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

`config/config.json` 已被 `.gitignore` 忽略，不会被提交；也不要手动把它加进版本库或发给任何人。

**方式二：环境变量**（适合容器/systemd，密钥不落盘；仍需先 `cp config/config.example.json config/config.json` 提供等级/名单等非密钥配置）

```bash
ROOT_PASSCODE='换成你的随机口令' \
TRIP_SALT='…' AUTH_SALT='…' CLIENT_SALT='…' BOT_SALT='…' \
node main.js
```

环境变量会覆盖配置文件中的同名字段。完整的环境变量列表见下文配置参考。

> 本地随手试跑时，如果确实只监听回环地址（`127.0.0.1`），可以设 `ETC_ALLOW_INSECURE_DEFAULTS=1` 临时允许模板占位密钥启动（空密钥仍会被拒绝）。**该开关在非回环监听或反向代理之后时无效，生产环境严禁使用。**

### 启动

```bash
npm start        # 等价于 node main.js
```

默认监听 `127.0.0.1:52764`（只绑回环，等待反向代理转发）。启动后可用冒烟测试验证（见下文「测试」），或用前端 ETC-client 连上 `ws://127.0.0.1:52764` 试聊。

> **`--force` 禁止在生产环境使用。** `node main.js --force` 会在模块加载出错时强行继续启动，服务器可能以残缺功能对外服务且掩盖真实故障。它只用于本地排查模块加载问题。

## 配置参考

配置分两层：主配置 `config.json`（仓库根目录，部署相关）与应用配置 `config/config.json`（聊天业务相关，由模板 `config/config.example.json` 复制而来）。环境变量覆盖两者中的对应字段，优先级最高。

### 主配置 `config.json`

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `projectName` | `"CSC-backend"` | 项目名，仅作标识 |
| `host` | `"127.0.0.1"` | 监听地址。生产环境保持回环，只让反向代理能连 |
| `port` | `52764` | 监听端口 |
| `baseDir` | （自动） | 仓库根目录，启动时自动填充，不要手改 |
| `hazel.debuggingMode` | `false` | 调试模式。生产环境保持 `false` |
| `hazel.moduleDirs` | 见文件 | Hazel 模块目录（init/src/boot.js），一般不要改 |
| `logDir` | `"./logs"` | 日志与存档目录 |
| `behindReverseProxy` | `false` | 是否在反向代理之后。设为 `true` 时取 `X-Forwarded-For` 作为客户端 IP，**前提是后端只绑回环且只有可信代理能连进来**，否则任何人都能伪造 IP 绕过限流/封禁 |
| `wsHeartbeatInterval` | `16000` | WebSocket 心跳间隔（毫秒） |
| `appConfigDir` | `"/config/config.json"` | 应用配置路径（相对仓库根） |
| `allowCIDRlistDir` | `"/config/allow.txt"` | IP 白名单（CIDR 列表）路径 |

### 应用配置 `config/config.json`

| 字段 | 说明 |
| --- | --- |
| `version` | 协议/服务版本字符串，会下发给客户端（`onlineSet.ver`、`setinfo.ver`） |
| `rootPasscode` | root 提权口令（客户端 `elevate` 命令使用）。必须改掉默认值，或用 `ROOT_PASSCODE` 覆盖 |
| `level` | 权限等级表：`root` 10、`admin` 4、`bot` 3、`member` 2、`user` 1、`guest` 0。一般不要改数值关系 |
| `adminList` / `memberList` / `botList` | 管理员/成员/机器人名单，填用户的 trip（6 字符），join 时按 trip 授予对应等级 |
| `dataMaximumLength` | 单条客户端消息的最大长度（字符），默认 `32768` |
| `rateLimiter` | 频率限制：`globalTimeRange` 统计窗口（毫秒）、`halfScoreTime` 分数减半周期（毫秒）、`limit` 上限分数 |
| `alertFrequency` | 告警频率相关参数（秒） |
| `sitePolicy` | 站点策略对象，预留 |
| `salts.trip` / `salts.auth` / `salts.client` / `salts.bot` | 四把 salt：分别用于 trip 生成、登录 key 校验、客户端名校验、机器人校验。必须全部换成随机值；**更换 salt 会使已发放的 trip/key 全部失效**，上线后不要轻易换 |

> trip/key 派生已改为 HMAC-SHA256（见 `src/command/guest/join.js` 头部注释）：旧算法派生的 trip/key 一次性失效，`adminList` / `memberList` / `botList` 中的旧 trip 也随之失效。升级后用户需用原密码重新加入以获取新 trip/key，部署者需把名单里的旧 trip 同步换成新 trip。这是预期行为，不是 bug。
| `logLevel` | 日志级别：`0` DEBUG、`1` LOG、`2` WARN、`3` ERROR，只记录不低于该级别的日志 |

### 环境变量

| 变量 | 覆盖 | 说明 |
| --- | --- | --- |
| `HOST` | `host` | 监听地址 |
| `PORT` | `port` | 监听端口 |
| `ROOT_PASSCODE` | `rootPasscode` | root 提权口令 |
| `TRIP_SALT` / `AUTH_SALT` / `CLIENT_SALT` / `BOT_SALT` | `salts.*` | 四把 salt |
| `LOG_DIR` | `logDir` | 日志与存档目录 |
| `BEHIND_REVERSE_PROXY` | `behindReverseProxy` | 设为 `1`/`true` 表示在反向代理之后（前提见上） |
| `ETC_APP_CONFIG` | `appConfigDir` | 应用配置文件的路径（绝对路径或相对仓库根） |
| `ETC_ALLOWED_ORIGINS` | `allowedOrigins` | 浏览器 Origin 白名单，逗号分隔完整 origin（如 `https://chat.example.com`）；同源与无 Origin 的非浏览器客户端默认放行，跨源托管前端必须在此列出其域名，`*` 表示关闭校验 |
| `ETC_NOTICE` | — | 首页公告位文案，经 `getinfo`/`getchannels` 的 `notice` 字段下发；未设置时为空字符串，长度上限 500 字符 |
| `ETC_ALLOW_INSECURE_DEFAULTS` | — | 设为 `1` 时，仅当监听回环地址且不在反向代理之后，才允许用模板占位密钥启动（空密钥仍拒绝）。仅供本地试跑，生产严禁 |

## 生产部署

### 反向代理（Nginx 提供 wss）

后端只讲明文 `ws://`，对外必须经反向代理升级为 `wss://`。前提条件：

1. 后端只绑回环：`host` 保持 `127.0.0.1`（或 `HOST=127.0.0.1`），防火墙不要放行 52764；
2. 主配置 `behindReverseProxy` 设为 `true`（或 `BEHIND_REVERSE_PROXY=1`），并确保只有本机代理能连到后端，否则 `X-Forwarded-For` 可被伪造；
3. 代理必须透传 WebSocket 的 `Upgrade` 头，并把真实客户端 IP 放进 `X-Forwarded-For`。

```nginx
server {
    listen 443 ssl;
    server_name chat.example.com;

    ssl_certificate     /etc/letsencrypt/live/chat.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/chat.example.com/privkey.pem;

    # 前端静态文件（ETC-client）可放在这里
    location / {
        root /var/www/etc-client;
        try_files $uri $uri/ =404;
    }

    # 聊天 WebSocket：对外 wss://chat.example.com/chat-ws
    location /chat-ws {
        proxy_pass http://127.0.0.1:52764;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        # 长连接：心跳间隔 16s，超时给足余量
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

前端的 WebSocket 地址相应设为 `wss://chat.example.com/chat-ws`。

### systemd 示例

密钥经 `EnvironmentFile` 注入（文件权限设为 `600`，不要进版本库）：

```ini
# /etc/systemd/system/etc-main.service
[Unit]
Description=ETO-Chat backend (ETC-main)
After=network.target

[Service]
Type=simple
User=etc-chat
WorkingDirectory=/opt/ETC-main
ExecStart=/usr/bin/node main.js
Environment=HOST=127.0.0.1
Environment=PORT=52764
Environment=BEHIND_REVERSE_PROXY=1
EnvironmentFile=/etc/etc-main/secrets.env
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

```bash
# /etc/etc-main/secrets.env（chmod 600）
ROOT_PASSCODE=换成随机口令
TRIP_SALT=换成随机值
AUTH_SALT=换成随机值
CLIENT_SALT=换成随机值
BOT_SALT=换成随机值
```

注意不要在 `ExecStart` 里加 `--force`（见上文）。

## 日志与隐私

日志写在 `logDir`（默认 `./logs`，可用 `LOG_DIR` 改），按天分文件：

- `YY-M-D.log.txt`：技术日志（年份两位、月日不补零），受 `logLevel` 控制；
- `YY-M-D.archive.txt`：聊天与操作存档。单文件超过 10MB 会轮转为同名 `.1`（覆盖上一份 `.1`）。

存档内容与隐私相关，部署者有责任知悉并向用户说明：

- **公开聊天会存档**：频道、trip、昵称与消息全文（`MSG`），以及 join/提权/管理操作等事件，记录中包含客户端 IP；
- **私聊（whisper）只存元数据**：发送者、接收者与时间，不存私聊正文；
- 除上述 10MB 轮转外，服务器不会自动删除跨天旧存档。保留期由部署者决定，建议用 logrotate 或定时任务按自己的隐私政策清理，并限制日志目录的读取权限（例如 `chmod 700 logs`、只让运行服务的用户可读）。

## 安全与限额说明

- 浏览器连接做 Origin 校验（见 `ETC_ALLOWED_ORIGINS`）；非浏览器客户端不带 Origin 时放行。
- 单条 chat/whisper/emote/broadcast 文本上限 16000 字符（与官方前端一致），超限回 `TOO_LARGE`。
- 用密码加入时密码长度须为 8–256 字符；已保存 trip/key 的免密重登不受影响。
- ban/mute 对有 trip 的用户按 trip 封禁（换 IP 无效、不连坐同 NAT 用户），匿名用户才按 IP；封禁状态只在内存，重启失效。
- 控制帧与数据帧均有 per-connection 帧率上限，洪泛连接会被断开。

## 测试

```bash
npm ci
npm test       # 自包含冒烟测试：随机端口起服务器，跑完自动清理
npm run check  # 对全部 JS 文件做 node --check 语法检查
```

冒烟测试（`test/smoke.mjs`）会以随机密钥、临时配置与临时日志目录启动一个真实服务器进程，用 ws 客户端验证 ping/getinfo、join、chat 广播、whisper、未知/系统命令名、畸形 JSON、权限与 elevate、mute/unmute 等协议行为；失败时会打印服务器输出与客户端最近收到的消息，并以非零码退出。

## 与上游的关系

- 本仓库是 [CrosSt-Chat/CSC-main](https://github.com/CrosSt-Chat/CSC-main)（十字街聊天室后端，原作者 Henrize）的 fork，十字街本身的协议与逻辑血统来自 [hack-chat/main](https://github.com/hack-chat/main/)。感谢上游作者的开源工作。
- 在上游基础上，本 fork 做了面向自部署的修改：默认只绑回环、密钥可经环境变量注入且默认密钥拒绝启动、应用配置模板与 `.gitignore` 隔离、协议健壮性与权限校验修复、部署文档与冒烟测试等。
- 上游的在线体验：[十字街聊天室](https://crosst.chat/)。本 fork 的问题请提在本仓库的 [issue](https://github.com/thepiationesl/ETC-main/issues)，不要去打扰上游。

## 开源协议

本项目遵循 [GNU General Public License v3.0 only](./LICENSE)（`GPL-3.0-only`）开放源代码，与上游一致。
