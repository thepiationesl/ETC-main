Since this website is mainly aimed at Chinese users, only Chinese is used in this repository. Thank you for your interest in this project.

# ETC-main（ETO-Chat 后端）

ETC-main 是 ETO-Chat 的后端，fork 自十字街聊天室的后端 [CrosSt-Chat/CSC-main](https://github.com/CrosSt-Chat/CSC-main)；十字街的整体使用逻辑与协议血统来自 [hack-chat/main](https://github.com/hack-chat/main/)。配套前端是 [thepiationesl/ETC-client](https://github.com/thepiationesl/ETC-client)，本仓库只包含后端：一个基于 Hazel Core 的极简 WebSocket 聊天服务器，唯一运行时依赖是 [`ws`](https://www.npmjs.com/package/ws)。

用户可以在聊天室内创建、加入频道；Markdown、LaTeX 等渲染由前端负责，后端只做身份、权限、限流与消息转发。协议细节见 [docs/protocol.md](docs/protocol.md)，本轮审计修复的变更记录见 [docs/changelog.md](docs/changelog.md)。

> **协议说明**：后端本身只提供明文 `ws://`，普通 HTTP 请求一律回 `426 Upgrade Required`。生产环境必须在前面加一层反向代理对外提供 `wss://`（见下文 Nginx / Caddy 示例），不要把后端端口直接暴露到公网。

## 快速开始

### 环境要求

- [Node.js](https://nodejs.org/) **24 或更高版本**（`package.json` 的 `engines` 为 `>=24`，仓库 `.nvmrc` 固定为 `24`；唯一依赖 `ws` 下限为 `^8.23.2`）。

### 安装

```bash
git clone https://github.com/thepiationesl/ETC-main.git
cd ETC-main
npm ci
```

### 首次配置（必做）

服务器带有 root 口令与四把 salt（trip/auth/client/bot）。**只要任一密钥为空、仍是旧模板默认值（`rootPasscode` 为 `root`、salt 以 `TEMPORARY` 开头），服务器就会拒绝启动并以非零码退出**——这是有意为之，不是 bug。首次部署必须先把密钥换成自己的随机值（建议每把至少 12 字符，短于 12 字符只警告不拒绝），有两种方式，任选其一，也可以混用（环境变量优先）：

**方式一：配置文件**

```bash
cp config/config.example.json config/config.json
chmod 600 config/config.json
```

然后编辑 `config/config.json`，把 `rootPasscode` 与 `salts` 下的四把 salt 全部换成随机值。生成随机值可以用：

```bash
openssl rand -hex 32
# 或（在仓库目录外、或带 --input-type=commonjs 时；仓库 package.json 是 type: module）
node --input-type=commonjs -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

`config/` 下的真实配置文件（`config/*.json`，模板除外）已被 `.gitignore` 忽略，不会被提交；也不要手动把它加进版本库或发给任何人。启动时若发现该文件权限不是 `600`，会警告并尝试自动收紧。

**方式二：环境变量**（适合容器/systemd，密钥不落盘；仍需先 `cp config/config.example.json config/config.json` 提供等级、名单等非密钥配置）

```bash
ROOT_PASSCODE='换成你的随机口令' \
TRIP_SALT='…' AUTH_SALT='…' CLIENT_SALT='…' BOT_SALT='…' \
npm start
```

环境变量会覆盖配置文件中的同名字段；经环境变量注入的密钥不会被 `saveConfig` 写回配置文件。完整的环境变量列表见下文「环境变量」。

> 本地随手试跑时，如果确实只监听回环地址（`127.0.0.1` / `::1` / `localhost`）且不在反向代理之后，可以设 `ETC_ALLOW_INSECURE_DEFAULTS=1` 临时允许旧模板占位密钥（`root` / `TEMPORARY…`）启动；**空密钥仍会被拒绝**，该开关在非回环监听或反向代理之后时无效，生产环境严禁使用。

### 启动

```bash
npm start        # 等价于 node main.js
```

默认监听 `127.0.0.1:52764`（只绑回环，等待反向代理转发）。启动成功后控制台打印 `WebSocket server listening on 127.0.0.1:52764`。可用冒烟测试验证（见下文「开发与测试」），或用前端 ETC-client 连上 `ws://127.0.0.1:52764` 试聊。

> **`--force` 禁止在生产环境使用。** `node main.js --force` 会在模块加载出错时强行继续启动，服务器可能以残缺功能对外服务且掩盖真实故障。它只用于本地排查模块加载问题。

## 配置参考

配置分两层：主配置 `config.json`（仓库根目录，部署相关）与应用配置 `config/config.json`（聊天业务相关，由模板 `config/config.example.json` 复制而来）。环境变量覆盖两者中的对应字段，优先级最高。应用配置会被监听：改文件后约 300ms 自动重载并校验，校验失败则保留旧配置继续运行；名单/等级变化会即时校准在线会话权限，盐或 root 口令变化会使相关旧会话失效/降权（见「安全须知」）。

### 主配置 `config.json`

| 字段 | 仓库默认值 | 说明 |
| --- | --- | --- |
| `projectName` | `"CSC-backend"` | 项目名，仅作启动日志标识 |
| `host` | `"127.0.0.1"` | 监听地址。生产环境保持回环，只让反向代理能连；缺失/为空时回退 `127.0.0.1` |
| `port` | `52764` | 监听端口（0–65535 整数，`0` 表示随机端口）；非法值拒绝启动 |
| `baseDir` | `""` | 仓库根目录，启动时由 `main.js` 按自身位置自动填充，手改无效 |
| `hazel.debuggingMode` | `false` | 调试模式：为 `true` 时模块直接从源码目录加载（不复制到临时目录），热重载可能命中模块缓存。生产环境保持 `false` |
| `hazel.moduleDirs` | `functionsDir: "/src"`、`initsDir: "/init"`、`staticDir: "/boot.js"` | Hazel 模块目录（相对仓库根），一般不要改 |
| `logDir` | `"./logs"` | 日志与存档目录；相对路径按仓库根解析 |
| `behindReverseProxy` | `false` | 是否在反向代理之后。设为 `true` 时取 `X-Forwarded-For` **最后一跳**作为客户端 IP、取 `X-Forwarded-Host` 首跳作对外 Host，**前提是后端只绑回环且只有可信代理能连进来**，否则任何人都能伪造 IP 绕过限流/封禁 |
| `allowedOrigins` | `[]` | 浏览器 Origin 白名单（完整 origin 数组，如 `["https://chat.example.com"]`）。同源、双回环与无 Origin 的非浏览器客户端默认放行，跨源托管前端必须在此列出其域名；`"*"` 表示关闭校验（不推荐）。可用 `ETC_ALLOWED_ORIGINS` 整体覆盖 |
| `wsHeartbeatInterval` | `16000` | WebSocket 心跳间隔（毫秒）；非法/缺失时回退 16000。连续两轮未回 pong 的连接会被回收 |
| `appConfigDir` | `"/config/config.json"` | 应用配置路径（相对仓库根拼接）；可用 `ETC_APP_CONFIG` 覆盖 |
| `allowCIDRlistDir` | `"/config/allow.txt"` | IP 白名单（CIDR 列表）路径（相对仓库根拼接）。文件缺失/不可读时拒绝启动；畸形行警告后跳过。注意这是 `/ipcheck` 检查的**豁免名单**，不是准入名单：不在名单内的 IP 照常能加入，只有开启 CIDR 检查的频道/全站才拦非豁免 IP。服务器另默认豁免 `127.0.0.1/24` 与 `::1/128` |
| `maxPayload`（可选，不在仓库文件中） | 缺失时 `65536` | 单个 WS 帧的字节上限，超限由 `ws` 断开连接 |
| `maxConnections`（可选） | 缺失时 `1000` | 全局并发连接上限，超限握手回 `503` |
| `maxConnectionsPerIP`（可选） | 缺失时 `20` | 单 IP 并发连接上限（IPv6 按 /64 聚合计数），超限握手回 `429` |
| `maxChannels`（可选） | 缺失时 `1000` | 同时存在的聊天室数量上限，超限时新建房间回 `warn/CHANNEL_LIMIT` |
| `maxBufferedAmount`（可选） | 缺失时 `262144`（256KiB） | 单 socket 发送缓冲上限，慢消费者超限会被断开 |

以上可选限额字段填非法值（非数字、小于 1）时一律回退默认值，不会变成「无限制」。

### 应用配置 `config/config.json`

| 字段 | 模板值 | 说明 |
| --- | --- | --- |
| `version` | `"2.0.0-beta"` | 版本字符串，经 `onlineSet.ver`、`setinfo.ver` 与 `/stats` 下发 |
| `rootPasscode` | `""`（必填） | root 提权口令（客户端 `elevate` 命令 / `/elevate` 使用）。必须改掉默认值，或用 `ROOT_PASSCODE` 覆盖 |
| `level` | `root` 10、`admin` 4、`bot` 3、`member` 2、`user` 1、`guest` 0 | 权限等级表。命令的 `requiredLevel` 是写死的数值门槛（user 1 / member 2 / admin 4 / root 10），加载时校验 `guest < 1 <= user < 2 <= member <= bot < 4 <= admin < 10 <= root`，不满足拒绝加载；一般不要改 |
| `adminList` / `botList` / `memberList` | `[]` | 管理员/机器人/成员名单，填用户的 trip（6 字符），join 时按 trip 授予对应等级（优先级 admin > bot > member）。`/addmem`、`/delmem`、`/addadmin`、`/deladmin` 会改写并保存此文件 |
| `dataMaximumLength` | `32768` | 单条客户端消息的最大长度（字符），超限回 `warn/TOO_LARGE` 不断开 |
| `rateLimiter.globalTimeRange` | `10000` | 全局频率估计的统计窗口（毫秒），影响 `/stats` 的 RPM 显示 |
| `rateLimiter.halfScoreTime` | `30000` | 单 IP 频率分数的减半周期（毫秒） |
| `rateLimiter.limit` | `26` | 单 IP 频率分数上限，达到即限流（回 `warn/RATE_LIMITED`，同一连接最多每 5 秒回一次） |
| `alertFrequency` | `180` | 预留字段，当前代码未使用，改它没有效果 |
| `sitePolicy` | `{}` | 预留字段，当前代码未使用，改它没有效果 |
| `salts.trip` | `""`（必填） | trip 派生盐：`trip = HMAC-SHA256(key=salts.trip, msg=password)` 的 base64 前 6 字符 |
| `salts.auth` | `""`（必填） | 登录 key 派生盐：`key = HMAC-SHA256(key=salts.auth, msg=trip)` 的 base64 前 32 字符 |
| `salts.client` | `""`（必填） | 官方客户端名校验盐：含「十字街」/「官方」关键字的 `clientName` 必须带 `clientKey = HMAC-SHA256(key=salts.client, msg=净化后名称)` 的 base64 前 32 字符，否则客户端名显示为 `null` |
| `salts.bot` | `""`（必填） | 当前代码未实际使用，但启动校验要求非空，仍须填随机值 |
| `logLevel` | `0` | 技术日志级别：`0` DEBUG、`1` LOG、`2` WARN、`3` ERROR，只记录不低于该级别的日志；非法/缺失时按 `0` |

校验口径：`rootPasscode`、四把 salt 必须是非空字符串；`level` 六个等级必须是数字且满足上表顺序；三个名单必须是字符串数组；`dataMaximumLength` 与 `rateLimiter` 三个字段必须是正数。任一不满足，启动时拒绝启动、热重载时保留旧配置。

### 环境变量

| 变量 | 覆盖 | 说明 |
| --- | --- | --- |
| `HOST` | `host` | 监听地址 |
| `PORT` | `port` | 监听端口（0–65535 整数，非法值拒绝启动） |
| `LOG_DIR` | `logDir` | 日志与存档目录；相对路径按仓库根解析 |
| `BEHIND_REVERSE_PROXY` | `behindReverseProxy` | `1`/`true` 为真、`0`/`false` 为假，其它值拒绝启动（前提见主配置表） |
| `ETC_APP_CONFIG` | `appConfigDir` | 应用配置文件的路径（绝对路径，或相对仓库根） |
| `ROOT_PASSCODE` | `rootPasscode` | root 提权口令 |
| `TRIP_SALT` / `AUTH_SALT` / `CLIENT_SALT` / `BOT_SALT` | `salts.trip` / `salts.auth` / `salts.client` / `salts.bot` | 四把 salt |
| `ETC_ALLOWED_ORIGINS` | `allowedOrigins` | 浏览器 Origin 白名单，逗号分隔完整 origin（如 `https://chat.example.com`）；设置时整体覆盖主配置的 `allowedOrigins`，`*` 表示关闭校验 |
| `ETC_NOTICE` | — | 首页公告位文案，经 `getinfo`/`getchannels` 的 `notice` 字段下发；未设置时为空字符串，长度上限 500 字符（按码点截断） |
| `ETC_ALLOW_INSECURE_DEFAULTS` | — | 设为 `1` 时，仅当监听回环地址且不在反向代理之后，才允许用旧模板占位密钥启动（空密钥仍拒绝）。仅供本地试跑，生产严禁 |

## 生产部署

### 反向代理（Nginx / Caddy 提供 wss）

后端只讲明文 `ws://`，对外必须经反向代理升级为 `wss://`。前提条件：

1. 后端只绑回环：`host` 保持 `127.0.0.1`（或 `HOST=127.0.0.1`），防火墙不要放行 52764；
2. 主配置 `behindReverseProxy` 设为 `true`（或 `BEHIND_REVERSE_PROXY=1`），并确保只有本机代理能连到后端，否则 `X-Forwarded-For` 可被伪造；
3. 代理必须透传 WebSocket 的 `Upgrade` 头，并把真实客户端 IP 放进 `X-Forwarded-For`、对外域名放进 `X-Forwarded-Host`（Origin 同源校验要用）。

Nginx 示例：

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
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        # 长连接：心跳间隔 16s，超时给足余量
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

Caddy 示例（自动申请证书、自动透传 Upgrade 与 `X-Forwarded-*` 头）：

```caddyfile
chat.example.com {
    # 前端静态文件（ETC-client）
    root * /var/www/etc-client
    file_server

    # 聊天 WebSocket：对外 wss://chat.example.com/chat-ws
    handle /chat-ws {
        reverse_proxy 127.0.0.1:52764
    }
}
```

两种方式下前端的 WebSocket 地址都设为 `wss://chat.example.com/chat-ws`。前端与后端同域时 Origin 校验自动放行；前端托管在其它域名时，必须把前端域名加进 `ETC_ALLOWED_ORIGINS`（或主配置 `allowedOrigins`），否则浏览器连接会被 `403` 拒绝。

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

注意不要在 `ExecStart` 里加 `--force`（见上文）。进程收到 `SIGTERM`/`SIGINT` 会优雅退出（断开全部连接、关闭监听，5 秒超时强退）。

## 安全须知

- **默认/空密钥拒绝启动**：`rootPasscode` 与四把 salt 任一为空、或仍是旧模板默认值（`root` / `TEMPORARY…`），服务器拒绝启动。密钥短于 12 字符只警告。真实配置文件权限应为 `600`，启动时会自动尝试收紧。
- **trip/key 已改 HMAC-SHA256 派生**：旧算法派生的 trip/key 一次性失效，用户需用原密码重新加入以获取新 trip/key；`adminList` / `botList` / `memberList` 中的旧 trip 也随之失效，部署者需把名单同步换成新 trip。这是预期行为，不是 bug。更换 `salts.trip` / `salts.auth` 同样会使已发放的 trip/key 全部失效，且在线会话会被判 `SESSION_EXPIRED` 断开；更换 `rootPasscode` 会使已提权的 root 会话降回原身份。
- **clientKey 需重签**：官方客户端名（含「十字街」/「官方」）的 `clientKey` 派生也已迁 HMAC-SHA256，旧 clientKey 失效，客户端需按 `HMAC-SHA256(key=salts.client, msg=净化后名称)` base64 前 32 字符重新签发，否则客户端名显示为 `null`（不影响聊天本身）。
- **跨源前端需 Origin 白名单**：浏览器连接做 Origin 校验（防跨站 WebSocket 劫持）；同源、双回环（本地开发跨端口）与无 Origin 的非浏览器客户端放行，`Origin: null` 仅在 Host 为回环时放行，其余跨源必须列入 `ETC_ALLOWED_ORIGINS` / `allowedOrigins`，否则握手 `403`。
- **ban/mute 仅内存、重启失效**：封禁（IP 与 trip 两份名单）、禁言、锁房/锁全站、CIDR 检查开关都只存在内存里，进程重启后全部清零；只有成员/管理员名单会写回应用配置文件持久化。有 trip 的用户按 trip 封禁/禁言（换 IP 无效、不连坐同 NAT 用户），匿名用户才按 IP。
- **反向代理前提**：`behindReverseProxy` 打开后服务器信任 `X-Forwarded-For` 最后一跳，后端必须只绑回环且只有可信代理能连进来。
- **限额一览**（默认值，均已在上文配置表中注明可调项）：单帧 65536 字节、单条消息 32768 字符、单条 chat/whisper/me/broadcast 文本 16000 字符、JSON 最多 16 个键且键长 ≤32 且值必须全是字符串、并发连接 1000（单 IP 20，IPv6 按 /64）、聊天室 1000、未 join 连接 60 秒回收（首页轮询 `getchannels` 可延后）、数据帧令牌桶容量 60 回填 20/秒、控制帧（ping/pong）容量 20 回填 0.5/秒、握手头超时 10 秒。用密码加入时密码长度须为 8–256 字符；已保存 trip/key 的免密重登不受影响。`elevate` 全站节流：10 分钟内失败 ≥20 次则全站冷却 5 分钟（冷却期内正确口令也拒绝）。

## 日志与隐私

日志写在 `logDir`（默认 `./logs`，可用 `LOG_DIR` 改），目录权限 `700`、文件权限 `600`，按天分文件：

- `YY-M-D.log.txt`：技术日志（年份两位、月日不补零），受 `logLevel` 控制；
- `YY-M-D.archive.txt`：聊天与操作存档。单文件超过 10MB 会轮转为同名 `.1`（覆盖上一份 `.1`）。

存档内容与隐私相关，部署者有责任知悉并向用户说明：

- **公开聊天会存档**：频道、trip、昵称与消息全文，以及 join/提权/管理操作等事件，记录中包含客户端 IP；
- **私聊（whisper）只存元数据**：发送者、接收者与频道，不存私聊正文；
- 除上述 10MB 轮转外，服务器不会自动删除跨天旧存档。保留期由部署者决定，建议用 logrotate 或定时任务按自己的隐私政策清理，并限制日志目录的读取权限。

## 命令面概览

客户端命令分两层：WebSocket JSON 命令（`{ "cmd": … }`，字段细节见 [docs/protocol.md](docs/protocol.md)）与聊天框斜杠命令（以 `/` 开头的 chat 文本）。在聊天室里发 `/help`（或 WS `{ "cmd": "help" }`）可按自身等级查看当前可用斜杠命令的完整列表，本文不逐条抄全表，只给分组概览：

- 访客（未 join，level 0）：`ping`、`getinfo`、`getchannels`、`join`；
- 普通用户（level 1）：`chat`、`whisper`、`invite`、`me`（emote）、`help`、`kickme`、`elevate`，斜杠快捷方式 `/w`、`/r`、`/me`；
- 成员（level 2）：`/stats`；
- 管理员（level 4）：`/ban`、`/banip`、`/unban`、`/unbanall`、`/mute`、`/unmute`、`/broadcast`、`/lockroom`、`/unlockroom`、`/locksite`、`/unlocksite`、`/ipcheck`、`/roomlist`、`/addmem`、`/delmem`；
- root（level 10）：`/addadmin`、`/deladmin`、`/reload`（热重载 `init/` 与 `src/` 模块）。

权限不足、命令不存在、系统命令名（如 `heartbeat`）被当作 cmd 发送时，统一回 `warn/MALFORMED_COMMAND`，不区分原因。

## 开发与测试

```bash
npm ci
npm run check  # 对全部 JS/MJS/CJS 文件做 node --check 语法检查（当前 56 个文件）
npm test       # 自包含冒烟测试：随机端口起真实服务器，跑完自动清理（当前 22 条用例）
```

冒烟测试（`test/smoke.mjs`）会以随机密钥（经环境变量注入）、临时应用配置与临时日志目录启动一个真实服务器进程，用 `ws` 客户端验证 ping/getinfo/getchannels、join（含 trip/key、昵称颜色）、chat 广播、whisper、invite、emote、`/help`、未知/系统命令名、畸形 JSON、权限与 elevate、mute/unmute、Origin 校验、文本上限、密码长度与控制帧洪泛等协议行为；失败时会打印服务器输出与客户端最近收到的消息，并以非零码退出。

CI（`.github/workflows/ci.yml`）在 push / pull request 时用 `.nvmrc` 的 Node 版本依次跑 `npm ci`、`npm run check`、`npm test`。Dependabot（`.github/dependabot.yml`）每周检查一次 npm 依赖更新。

新增模块时参考 `init/example.js.txt`（init 模块：导出 `run` + `priority`）与 `src/command/example.js.txt`（命令模块：导出 `run`、可选 `execByChat`、`name`、`requiredLevel`、`requiredData`、`moduleType`）；`.txt` 后缀使加载器跳过它们，复制为 `.js` 后即被加载。加载器会递归加载 `init/` 与 `src/` 下全部 `.js`/`.mjs` 文件（路径段以 `_` 开头的文件/目录跳过），命令名以模块导出的 `name` 为准，与文件名无关。

## 目录结构

```text
ETC-main/
├── main.js                  # 入口：读主配置、合并环境变量、启动 Hazel
├── boot.js                  # 建 WS/HTTP 服务器：Origin 校验、连接上限、心跳
├── config.json              # 主配置（部署相关，无密钥）
├── config/
│   ├── config.example.json  # 应用配置模板（复制为 config.json 并填密钥）
│   └── allow.txt            # CIDR 豁免名单（/ipcheck 检查时豁免）
├── hazel/                   # Hazel Core 模块加载器（init 按 priority、src 按 name）
├── init/                    # 初始化模块，挂载 core.* 能力
│   ├── utility.js           # 地址/限流分键/连接计数等工具
│   ├── example.js.txt       # init 模块模板（加载器跳过）
│   ├── core/                # 应用配置、日志、限流、CIDR、错误处理、统计
│   └── ws/                  # 消息分发、回复、校验、断开清理、会话校准等
├── src/                     # 功能模块（热重载范围）
│   ├── command/
│   │   ├── guest/           # ping / getinfo / getchannels / join
│   │   ├── user/            # chat / whisper / invite / me / help / kickme / w / r
│   │   ├── member/          # stats
│   │   ├── admin/           # ban / mute / lock / broadcast 等管理命令
│   │   ├── root/            # elevate / addadmin / deladmin / reload
│   │   └── example.js.txt   # 命令模块模板（加载器跳过）
│   └── ws/                  # handle-connection（连接接入）、heartbeat（心跳回收）
├── test/
│   └── smoke.mjs            # 自包含冒烟测试（npm test）
├── docs/
│   ├── protocol.md          # WebSocket 协议说明
│   └── changelog.md         # 变更记录
├── .github/                 # CI workflow 与 Dependabot 配置
├── package.json             # 唯一依赖 ws；engines node >=24
└── LICENSE                  # GPL-3.0-only
```

注：`init/ws/handle-massage.js` 的文件名是历史拼写（massage 而非 message），代码注释已注明保持不变，改名没有功能收益。

## 与上游的关系

- 本仓库是 [CrosSt-Chat/CSC-main](https://github.com/CrosSt-Chat/CSC-main)（十字街聊天室后端，原作者 Henrize）的 fork，十字街本身的协议与逻辑血统来自 [hack-chat/main](https://github.com/hack-chat/main/)。感谢上游作者的开源工作。
- 在上游基础上，本 fork 做了面向自部署的修改：默认只绑回环、密钥可经环境变量注入且默认密钥拒绝启动、应用配置模板与 `.gitignore` 隔离、协议健壮性与权限校验修复、部署文档与冒烟测试等，详见 [docs/changelog.md](docs/changelog.md)。
- 上游的在线体验：[十字街聊天室](https://crosst.chat/)。本 fork 的问题请提在本仓库的 [issue](https://github.com/thepiationesl/ETC-main/issues)，不要去打扰上游。

## 开源协议

本项目遵循 [GNU General Public License v3.0 only](./LICENSE)（`GPL-3.0-only`）开放源代码，与上游一致。
