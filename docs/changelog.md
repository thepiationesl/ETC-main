# 变更记录

本文件按主题归纳重要变更，不逐 commit 抄录。部署者升级前请先看「不兼容变更」。

## 未发布：2026-12-13 全面审计修复（分支 `fix/audit-2026-12-13`）

对 fork 自十字街 CSC-main 的后端做了一轮全面审计与修复：安全加固、传输层限流、协议与 ETC-client 对齐、Node 24 升级，并补齐测试与文档。

### 不兼容变更（升级必读）

- **trip/key 改 HMAC-SHA256 派生**：`trip = HMAC-SHA256(key=salts.trip, msg=password)` base64 前 6 字符，`key = HMAC-SHA256(key=salts.auth, msg=trip)` base64 前 32 字符。旧算法派生的 trip/key 一次性失效，用户需用原密码重新加入获取新 trip/key；`adminList` / `botList` / `memberList` 里的旧 trip 必须同步换成新 trip，否则管理员/成员身份丢失。
- **clientKey 需重签**：官方客户端名（含「十字街」/「官方」）的 `clientKey` 改为 `HMAC-SHA256(key=salts.client, msg=净化后名称)` base64 前 32 字符，旧 clientKey 失效；未重签的客户端名显示为 `null`（不影响聊天）。
- **默认/空密钥拒绝启动**：`rootPasscode` 与四把 salt 任一为空、或仍是旧模板默认值（`root` / `TEMPORARY…`），服务器拒绝启动。密钥可经环境变量注入（`ROOT_PASSCODE`、`TRIP_SALT`、`AUTH_SALT`、`CLIENT_SALT`、`BOT_SALT`），应用配置改为模板 `config/config.example.json` + 真实文件 `config/config.json`（已被 `.gitignore` 忽略，权限自动收紧到 `600`）。仅回环本地试跑可用 `ETC_ALLOW_INSECURE_DEFAULTS=1` 临时放行占位密钥，空密钥仍拒绝。
- **默认只绑回环**：默认监听 `127.0.0.1:52764`，生产环境需反向代理提供 `wss://` 并设 `behindReverseProxy`；跨源托管的前端必须把域名加进 `ETC_ALLOWED_ORIGINS` / `allowedOrigins`，否则浏览器连接被 Origin 校验 `403`。
- **密码长度要求**：用密码 join 时密码须为 8–256 字符，短密码不再生成 trip；已保存 trip/key 的免密重登不受影响。
- **Node 24**：`engines` 提升为 `>=24`，`.nvmrc` 固定 24，唯一依赖 `ws` 下限提升为 `^8.23.2`（含 CVE-2024-37890 修复）。

### 安全加固

- 配置严格校验：应用配置缺失/JSON 非法/schema 不合法（等级顺序、名单类型、限额正数等）时启动失败、热重载保留旧配置，不再静默用空配置运行；解析错误不回显文件内容。名单变更保存失败时回滚。
- 身份与权限：trip/key/clientKey 恒定时间比较；保留字 trip（`/ROOT/`、`/Time/`、`BODCST`）拒绝登录与入名单；`elevate` 全站节流（10 分钟失败 ≥20 次冷却 5 分钟）；配置热重载/热重载代码后在线会话按新名单/盐/口令校准权限，盐轮换判 `SESSION_EXPIRED`、口令轮换使 root 会话降权。
- 管理操作层级保护：ban/mute 不能作用于权限不低于自己的用户（同 trip/同 IP 集合一并检查，调用者本人不计入）；`kickme` 不能踢 root，且同 IP 路径仅限双方都无 trip；`banip` 不能封回环、自己 IP 或高权限用户所在 IP。
- ban/mute 改 trip 维度优先：有 trip 的用户按 trip 封禁/禁言（换 IP 无效、不连坐同 NAT），匿名才按 IP；`unban` 支持 IP 与 trip，`unmute` 双删。封禁/禁言/锁房等状态仍只在内存，重启失效。
- Origin 校验防跨站 WebSocket 劫持：同源、双回环、无 Origin 放行，`Origin: null` 仅回环 Host 放行，其余须在白名单。
- 输入与日志：客户端 JSON 键数/键长/全字符串值校验，原型污染键断开；畸形输入日志只记截断预览并脱敏密码类字段；日志目录 `700`/文件 `600`、控制字符净化、敏感键脱敏、私聊存档只记元数据不记正文。

### 传输层与限流

- 连接上限：全局并发 1000、单 IP 20（IPv6 按 /64 聚合），握手阶段拒绝（`503`/`429`）且不占用名额；未 join 连接 60 秒回收；心跳两轮未回 pong 回收半开连接。
- 帧级限流：单帧字节上限 65536、单条消息 32768 字符、chat/whisper/me/broadcast 文本 16000 字符；per-connection 数据帧/控制帧令牌桶防洪泛；慢消费者发送缓冲超 256KiB 断开；握手头/请求超时防 slowloris；关闭 permessage-deflate。
- 聊天室数量上限 1000；`roomlist` 输出上限 8000 字符；频率限制器分数衰减与记录清扫，IPv6 按 /64 分键。
- CIDR 豁免名单支持 IPv6（`config/allow.txt`，底层 `node:net` BlockList），文件缺失时启动失败、畸形行跳过并警告。

### 协议与功能对齐（与 ETC-client）

- `onlineSet` 新增结构化 `users` 列表与自身 `nick`/`channel`/`level`/`utype`/`color`/`ver`，旧 `nicks` 保持原义；`onlineAdd`/`onlineRemove` 带 `level`/`utype`/`channel`（`onlineAdd` 另带 `color`/`client`）。
- `chat`/whisper/emote 字段对齐：`type`、`level`、`utype`、`color`、`member`、`admin`；whisper 带 `from`/`to`，emote 为 `info/EMOTE` 带 `from`；所有下行消息统一带毫秒 `time`。
- 昵称颜色：join 可选 `color`（只接受 `#rrggbb`，规范化小写下发，非法忽略为 `null`）。
- 首页信息：`getinfo` 的 `setinfo` 新增公共频道列表 `channels` 与公告 `notice`（`ETC_NOTICE`，上限 500 字符）；新增 `getchannels` 命令回 `publicchannels` 且不关连接，供首页轮询。`Pri_` 私房与锁定频道不列出。
- 新增 `/help`：按调用者等级列出可用斜杠命令（文本 + `extraData.commands` 结构化表），只回调用者。
- 邀请 `info/INVITE` 顶层带 `from`/`type: "invite"`，`extraData` 带 `from`/`nick`/`target`/`channel`；私房名改为密码学随机后缀。
- `info`/`warn` 统一带机器可读 `code`，管理类广播带结构化 `extraData`（维度、目标、时长等）。完整协议见 [protocol.md](protocol.md)。
- 文案去十字街品牌化：锁房/封禁等提示改为 ETO-Chat 口径。

### 工程与文档

- 新增自包含冒烟测试 `test/smoke.mjs`（`npm test`，22 条用例，随机端口/随机密钥/临时配置，跑完自动清理）与语法检查 `npm run check`（56 个文件）。
- 新增 GitHub Actions CI（push/PR 跑 `npm ci` + check + test）与 Dependabot（每周查 npm 更新）；补 `package-lock.json` 与 package 元数据。
- README 重写：快速开始、配置全表、环境变量、Nginx/Caddy 反代与 systemd 示例、安全须知、目录结构；新增本文与 [protocol.md](protocol.md)；`.gitignore` 补全真实配置、日志、密钥与临时文件。
- 模块热重载更可靠：加载失败保留旧函数与旧配置，`/reload` 如实回报成败；优雅退出（`SIGTERM`/`SIGINT`）。

## 更早版本

本 fork 的上游是十字街聊天室后端 [CrosSt-Chat/CSC-main](https://github.com/CrosSt-Chat/CSC-main)（协议血统来自 hack.chat），上游变更不在此记录。
