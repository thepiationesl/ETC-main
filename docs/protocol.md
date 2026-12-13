# ETC-main WebSocket 协议说明

本文对照服务端代码（`init/ws/handle-massage.js` 的分发校验、`src/command/**` 各命令模块、`init/ws/ws-reply.js` / `init/ws/server.js` 的下行封装）逐项核实，描述 ETC-main 与客户端（ETC-client）之间的 WebSocket JSON 协议。部署与配置见 [README](../README.md)。

## 传输层约定

- 连接地址：后端明文 `ws://<host>:<port>`（默认 `127.0.0.1:52764`），生产环境经反向代理对外 `wss://`。服务器不区分 URL 路径，任意路径的升级请求都接受；普通 HTTP 请求回 `426 Upgrade Required`。
- 握手阶段校验：浏览器 `Origin` 不在白名单且非同源/双回环时回 `403`；全局并发连接超限回 `503`；单 IP（IPv6 按 /64 聚合）并发超限回 `429`。默认值见 README 配置表。
- 只接受**文本帧 JSON**：二进制帧直接断开连接；非 JSON 文本断开连接；JSON 不是对象（`null`、数组、标量）回 `warn/MALFORMED_COMMAND` 后断开。
- 客户端消息的硬性格式（`init/ws/handle-massage.js` 分发前校验）：
- 必须有 `cmd` 字段；缺失/为空字符串时静默忽略（不断开、不回复）。
- 对象键数 ≤ 16，键长 ≤ 32 字符；出现 `__proto__` / `prototype` / `constructor` 键直接断开。
- **所有字段值必须是字符串**（数字、布尔、对象、数组一律断开）。例如 `mute` 的 `mins` 要传 `"10"` 而不是 `10`。
- 单条消息字符数 ≤ 应用配置 `dataMaximumLength`（默认 32768），超限回 `warn/TOO_LARGE` 不断开；单个 WS 帧字节数 ≤ 主配置 `maxPayload`（默认 65536），超限由 `ws` 断开。
- `chat` / `whisper` / `me` / `broadcast` 的 `text` 字符数 ≤ 16000，超限回 `warn/TOO_LARGE` 不断开。
- 未知 `cmd`、系统命令名（如 `heartbeat`、`handle-connection`）、权限等级不足、缺必填字段，统一回 `warn/MALFORMED_COMMAND`，不区分原因，不断开连接。
- 未 join（还没成功发过 `join`）的连接最长存活 60 秒，超时断开；成功发 `getchannels` 可延后该截止（首页轮询保活）。`getinfo` 回复后服务器主动关闭连接。
- 服务器每 16 秒（主配置 `wsHeartbeatInterval`）发一次 WS ping，连续两轮未回 pong 的连接被回收。客户端主动 ping/pong 与数据帧都有 per-connection 令牌桶限流（控制帧容量 20、回填 0.5/秒；数据帧容量 60、回填 20/秒），超限断开。
- 频率限制：单 IP（IPv6 按 /64）有分数制限流（应用配置 `rateLimiter`，默认上限 26 分、30 秒减半），各命令按权重计分，超限后消息被丢弃并回 `warn/RATE_LIMITED`（同一连接最多每 5 秒回一次）。

## 通用字段与身份

- 所有服务器下行消息都带 `time`（number，毫秒级 Unix 时间戳）。
- 权限等级 `level`（number）：guest 0、user 1、member 2、bot 3、admin 4、root 10（应用配置 `level`，顺序受校验）。下文「所需等级」即命令模块的 `requiredLevel`，连接的当前等级低于它时回 `MALFORMED_COMMAND`。未 join 的连接等级为 0；join 成功后按 trip 名单授予 user/member/bot/admin；`elevate` 成功后为 root。
- 身份字符串 `utype`：`"GUEST"`（未 join 时的内部值，一般不下发）、`"USER"`、`"MEMBER"`、`"BOT"`、`"ADMIN"`、`"ROOT"`。
- `trip`：6 字符识别码（`[a-zA-Z0-9+/]{6}`）。下行消息里无 trip 的用户：`onlineSet.users[].trip` / `onlineAdd.trip` / `onlineRemove.trip` / whisper 的 `trip` 用单个空格 `" "` 占位；`chat` 与 emote 的 `info` 则**省略** `trip` 字段。保留字 trip `/ROOT/`、`/Time/`、`BODCST` 是系统消息标识，不能用于登录。
- `color`：昵称颜色，小写 `#rrggbb` 字符串或 `null`（未设置/非法）。join 时可选传入，非法值被忽略为 `null`，绝不原样下发。
- 昵称规则：1–16 字符，只允许字母、数字、汉字与 `_-+.:;`（特殊字符最多 3 个，汉字按 1.3 字符计长）。频道名规则：1–20 字符，只允许字母、数字、汉字与 `_-`。同频道昵称大小写不敏感判重。

## 客户端 → 服务端

下表「必填/可选」字段均为字符串。带斜杠形式的是聊天框命令：把整行作为 `chat` 的 `text` 发送（`text` 以 `/` 开头时服务端按命令解析，未知/权限不足同样回 `MALFORMED_COMMAND`），参数解析见各行说明；无斜杠形式的只能用 WS cmd 调用。

### 访客命令（level 0，未 join 可用）

| cmd | 必填字段 | 可选字段 | 说明 |
| --- | --- | --- | --- |
| `ping` | — | — | 回 `pong` |
| `getinfo` | — | — | 首页信息：回 `setinfo` 后服务器关闭连接 |
| `getchannels` | — | — | 回 `publicchannels`，不关连接，可轮询；成功后延后未 join 截止 |
| `join` | `channel`、`nick` | `password`、`trip`+`key`、`color`、`clientName`、`clientKey` | 加入/创建频道，成功回 `onlineSet` 并向房内其他人广播 `onlineAdd`。身份三选一：都不带为匿名；带 `password`（8–256 字符）由密码派生 trip；带 `trip`+`key`（必须成对，`key` 为 32 字符 `[a-zA-Z0-9+/]`）免密重登。`color` 只接受 `#rrggbb`。`clientName` ≤64 字符，净化后展示在 `onlineAdd.client`；含「十字街」/「官方」关键字时必须带合法 `clientKey`（32 字符，HMAC 派生，见 README），否则 `client` 显示为 `"null"`。已 join 的连接重复 join 回 `warn/ALREADY_JOINED` 不断开；多数 join 失败（频道名/昵称非法、密码长度、trip 校验失败、重名、锁房、被封禁等）回对应 `warn` 后关闭连接，`trip`+`key` 校验失败回 `infoInvalid` 后关闭 |

### 普通用户命令（level 1，已 join）

| cmd | 必填字段 | 斜杠形式 | 说明 |
| --- | --- | --- | --- |
| `chat` | `text` | —（斜杠命令的载体） | 向本频道广播 `chat`（`type: "chat"`）。`text` 去首尾空白后为空则静默忽略；频道超过 3 分钟无消息时先广播一条 `info/CHAT_TIME` |
| `whisper` | `nick`、`text` | —（用 `/w`、`/r`） | 私聊本频道用户：双方各收一条 `chat`（`type: "whisper"`），见下行表。`text` 去空白后为空回 `MALFORMED_COMMAND` |
| `invite` | `nick` | — | 邀请本频道用户加入频道；可选字段 `channel`（不带则生成 `Pri_` + 12 位随机后缀的私房名）。目标收 `info/INVITE`，邀请者收 `info/INVITE_SENT` |
| `me` | `text` | `/me <动作>` | 状态消息：全房广播 `info/EMOTE`。斜杠形式参数为空回 `MALFORMED_COMMAND` |
| `help` | — | `/help`（必须严格相等，带多余字符拒绝） | 只回调用者一条 `info/HELP`，按等级列出可用斜杠命令 |
| `kickme` | `nick` | `/kickme <昵称>` | 断开「自己」的另一条连接：双方同 trip，或双方都无 trip 且同 IP 时才生效；不能踢 root。目标收 `info/KICKED_BY_SELF`，调用者收 `info/KICKED` |
| `elevate` | `passcode` | `/elevate <口令>` | 用 root 口令提权：成功回 `info/PERMISSION_UPDATE`，trip 变为 `/ROOT/`；失败回 `warn/ELEVATE_FAILED`（全站节流：10 分钟失败 ≥20 次冷却 5 分钟，冷却期回同样的失败） |
| `w` | — | `/w <昵称> <消息>` | 私聊快捷方式。**直接用 WS cmd 调用只回 `MALFORMED_COMMAND`**，只能经聊天框斜杠形式使用 |
| `r` | — | `/r <消息>` | 回复上一个私聊对象（无记录回 `warn/NO_LAST_WHISPER`）。直接用 WS cmd 调用只回 `MALFORMED_COMMAND` |

### 成员命令（level 2）

| cmd | 必填字段 | 斜杠形式 | 说明 |
| --- | --- | --- | --- |
| `stats` | — | `/stats`（必须严格相等） | 回 `info/STATS`：运行状态文本 + 结构化 `extraData` |

### 管理员命令（level 4）

| cmd | 必填字段 | 斜杠形式 | 说明 |
| --- | --- | --- | --- |
| `ban` | `nick` | `/ban <昵称>` | 封禁本频道用户并断开其连接：有 trip 按 trip 封（同 trip 连接全断），匿名按 IP 封。不能封权限不低于自己的用户。全体管理员收 `info/BAN_USER` 广播 |
| `banip` | `ip` | `/banip <IP>` | 按 IP 封禁（IPv4/IPv6 均可，存规范化形式）并断开该 IP 的连接；不能封回环地址、自己的 IP、或有权限不低于自己的用户所在的 IP。管理员收 `info/BAN_IP` |
| `unban` | `address` | `/unban <IP\|trip>` | 解封 IP 或 trip，管理员收 `info/UNBAN_IP` / `info/UNBAN_TRIP`；两者都不合法回 `warn/IP_INVALID` |
| `unbanall` | — | `/unbanall`（必须严格相等） | 解封全部 IP 与 trip，管理员收 `info/UNBAN_ALL` |
| `mute` | `nick`、`mins` | `/mute <昵称> [分钟]`（默认 10） | 禁言：有 trip 按 trip、匿名按 IP。`mins` 必须是十进制整数字符串，1–43200（30 天），超限回 `warn/MUTE_TOO_LONG`。不能禁言权限不低于自己的用户。管理员收 `info/MUTE_USER`。被禁言者发言回 `warn/MUTED` |
| `unmute` | `nick` | `/unmute <昵称>` | 解除禁言（IP 与 trip 两份记录双删），管理员收 `info/UNMUTE_USER`；未被禁言回 `warn/USER_NOT_MUTED` |
| `broadcast` | `text` | `/broadcast <消息>` | 向全站已 join 用户（level ≥ user）广播 `info/BROADCAST`；空文本回 `warn/BROADCAST_EMPTY`（WS 形式） |
| `lockroom` | `type`（`"kick"` / `"no-kick"`） | `/lockroom [kick\|no-kick]`（默认 kick） | 锁定本频道：非成员不能再加入；`kick` 时房内非成员收 `warn/CHANNEL_LOCKED` 并被断开。房内成员收 `info/CHANNEL_ARE_LOCKED` |
| `unlockroom` | — | `/unlockroom`（必须严格相等） | 解锁本频道，房内成员收 `info/CHANNEL_ARE_UNLOCKED` |
| `locksite` | `type`（`"kick"` / `"no-kick"`） | `/locksite [kick\|no-kick]`（默认 kick） | 锁定全站全部频道，语义同 `lockroom`；全体成员收 `info/SITE_ARE_LOCKED` |
| `unlocksite` | — | `/unlocksite`（必须严格相等） | 解锁全站，全体成员收 `info/SITE_ARE_UNLOCKED` |
| `ipcheck` | `rule`（`"on"` / `"off"`）、`type`（`"global"` / `"channel"`） | `/ipcheck <on\|off> [global\|channel]`（默认 global） | 开关 CIDR 检查：开启后不在 `config/allow.txt` 豁免名单内的 IP 不能加入（全站或本频道）。全体成员收对应的 `info/*_CIDR_CHECK_ON/OFF` |
| `roomlist` | — | `/roomlist`（必须严格相等） | 回 `info/ROOMLIST`：全部房间与房内用户文本列表（上限 8000 字符，超出截断注明）。含 `Pri_` 私房，仅管理员可见 |
| `addmem` | `trip` | `/addmem <trip>` | 把 trip 加入成员名单并保存配置；在线的该 trip 用户即时升为 member 并收 `info/PERMISSION_UPDATE`，全体成员收 `info/MEMBER_ADD` 广播 |
| `delmem` | `trip` | `/delmem <trip>` | 把 trip 移出成员名单并保存配置；在线用户即时降为 user，全体成员收 `info/MEMBER_REMOVE` 广播 |

### root 命令（level 10）

| cmd | 必填字段 | 斜杠形式 | 说明 |
| --- | --- | --- | --- |
| `addadmin` | `trip` | `/addadmin <trip>` | 把 trip 加入管理员名单（若原是成员先移出成员名单）并保存配置；在线用户即时升为 admin，全体成员收 `info/ADMIN_ADD` 广播 |
| `deladmin` | `trip` | `/deladmin <trip>` | 把 trip 移出管理员名单并保存配置；在线用户即时降为 user，全体成员收 `info/ADMIN_REMOVE` 广播 |
| `reload` | — | `/reload`（去首尾空白后须为 `/reload`） | 热重载 `init/` 与 `src/` 模块：先回 `info/ROOT`（已接收），成功回 `info/RELOAD_COMPLETE`，失败回 `warn/RELOAD_FAILED` 且旧代码旧配置继续运行。重载后在线会话按新配置校准权限 |

注：`addmem` / `delmem` / `addadmin` / `deladmin` 的 `trip` 必须是合法 6 字符 trip 且非保留字，否则回 `warn/INVALID_TRIP` 或 `warn/PERMISSION_DENIED`；配置保存失败时操作回滚并回 `warn/CONFIG_SAVE_FAILED`。

## 服务端 → 客户端

下行 `cmd` 共 10 种。所有消息带 `time`（number，毫秒时间戳），下表不再重复列出。

### `pong`

`ping` 的回复。只有 `cmd` 与 `time`。

### `setinfo`

`getinfo` 的回复，之后服务器关闭连接。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `ver` | string | 应用配置 `version` |
| `online` | number | 当前在线连接数（底层 HTTP 连接数） |
| `channels` | array | 公共频道列表 `[{ name: string, count: number}]`：只含有人、非 `Pri_` 开头、未锁定的频道，隐身用户不计数，按人数降序（同人数按名升序），上限 50；全站锁定时为空数组 |
| `notice` | string | 首页公告（环境变量 `ETC_NOTICE`，未设置为空字符串，上限 500 字符） |

### `publicchannels`

`getchannels` 的回复，不关连接。字段：`channels`、`notice`，口径与 `setinfo` 相同（`channels` 有 1 秒服务端缓存）。

### `onlineSet`

`join` 成功后只回给加入者本人。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `nicks` | string[] | 加入前已在房内（非隐身）用户的昵称，**不含自己**（旧字段，保持原义） |
| `users` | array | 含自己在内的全房结构化列表，每项 `{ nick: string, trip: string, level: number, utype: string, color: string\|null}`；无 trip 者 `trip` 为 `" "` |
| `nick` | string | 自己的昵称 |
| `color` | string\|null | 自己的昵称颜色（小写 `#rrggbb` 或 `null`） |
| `channel` | string | 加入的频道名 |
| `level` | number | 自己的权限等级 |
| `utype` | string | 自己的身份（`USER`/`MEMBER`/`BOT`/`ADMIN`） |
| `ver` | string | 应用配置 `version` |
| `trip` | string（可选） | 有 trip 时才带：自己的 trip |
| `key` | string（可选） | 有 trip 时才带：32 字符登录 key，客户端保存后可免密重登 |

### `onlineAdd` / `onlineRemove`

有人加入/离开频道时广播给房内其他人（离开者本人收不到；房空则不广播）。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `nick` | string | 加入/离开者昵称 |
| `trip` | string | 其 trip，无 trip 为 `" "` |
| `level` | number | 其权限等级 |
| `utype` | string | 其身份 |
| `channel` | string | 频道名 |
| `color` | string\|null | 仅 `onlineAdd`：其昵称颜色 |
| `client` | string | 仅 `onlineAdd`：其客户端名（净化后），未提供/未通过官方名校验为 `"null"` |

### `chat`

普通聊天与私聊共用，靠 `type` 区分。

普通聊天（`type: "chat"`，全房广播，含发送者）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `type` | string | `"chat"` |
| `nick` | string | 发送者昵称 |
| `level` / `utype` | number / string | 发送者等级与身份 |
| `color` | string\|null | 发送者昵称颜色 |
| `member` / `admin` | boolean | 发送者等级是否达到 member / admin |
| `text` | string | 消息文本（已去首尾空白） |
| `trip` | string（可选） | 发送者 trip，无 trip 时省略该字段 |

私聊（`type: "whisper"`，发送者与接收者各收一条）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `type` | string | `"whisper"` |
| `from` | string | 发送者昵称（两条都一样，前端靠 `from` 是否等于自己区分收/发） |
| `to` | string | 接收者昵称 |
| `level` / `utype` / `color` / `member` / `admin` | 同上 | 发送者的等级、身份、颜色与标记 |
| `nick` | string | 展示名：接收者收到的是 ` <发送者>`，发送者回显的是 ` <接收者>` |
| `trip` | string | 接收者收到的为发送者 trip，发送者回显的为接收者 trip；无 trip 为 `" "` |
| `text` | string | 消息文本 |

### `info` / `warn`

提示与警告，形状相同：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `code` | string | 机器可读的代码（见下表），前端应按 `code` 分发，不要解析 `text` |
| `text` | string | 给人看的中文文案（可能含 Markdown，如 `/help`、`/stats`、锁房提示） |
| `extraData` | object（可选） | 结构化附加数据，有才带，形状见下表 |
| 其它顶层字段 | 视 code 而定 | 个别 code 带顶层附加字段（如 `INVITE` 的 `from`、`type`），见下表 |

`info` 的 code（全部现行值）：

| code | 触发 | extraData / 顶层字段 |
| --- | --- | --- |
| `HELP` | `/help`，只回调用者 | `extraData: { commands: [{ name, usage, description, requiredLevel}]}`，只列调用者等级可用的斜杠命令 |
| `EMOTE` | `/me` / `me`，全房广播 | 顶层带 `type: "emote"`、`from`、`nick`、`level`、`utype`、`color`、`member`、`admin`，有 trip 时带 `trip`；`text` 为 `@<昵称> <动作>` |
| `CHAT_TIME` | 频道闲置超 3 分钟后的第一条 chat 前广播 | 顶层 `trip: "/Time/"`，`text` 为 `HH:MM` |
| `BROADCAST` | `/broadcast`，全站已 join 用户 | 顶层 `trip: "BODCST"` |
| `INVITE` | 收到邀请，只回目标 | 顶层 `from`（邀请者）、`type: "invite"`；`extraData: { from, nick, target, channel}`（`nick` 为邀请者，兼容旧字段） |
| `INVITE_SENT` | 邀请已发出，只回邀请者 | 顶层 `from`（自己）；`extraData: { from, target, channel}` |
| `PERMISSION_UPDATE` | elevate 成功、名单变更、配置重载校准后权限变化 | `extraData: { level: number, utype: string}`（新等级与身份） |
| `KICKED` / `KICKED_BY_SELF` | `/kickme` 成功 | `KICKED` 带 `extraData: { nick}`（被断开者） |
| `STATS` | `/stats` | `extraData: { uptime, lastReload, frequency, online, channels, usersJoined, messagesSent, homepageVisit}`（均为 number；`uptime`/`lastReload` 为毫秒，`frequency` 为估计 RPM） |
| `ROOMLIST` | `/roomlist` | 无 extraData，列表在 `text` |
| `ROOT` / `RELOAD_COMPLETE` | `/reload` 已接收 / 重载完成 | 无 extraData |
| `MEMBER_ADD` / `MEMBER_REMOVE` / `ADMIN_ADD` / `ADMIN_REMOVE` | 名单变更，全体成员广播 | `extraData: { trip}` |
| `BAN_USER` | `/ban`，全体管理员广播 | `extraData: { from, channel, target, dimension: "trip"\|"ip", trip?, ip?}`（按维度带 `trip` 或 `ip`） |
| `BAN_IP` | `/banip`，全体管理员广播 | `extraData: { from, ip}` |
| `UNBAN_IP` / `UNBAN_TRIP` / `UNBAN_ALL` | 解封，全体管理员广播 | `extraData: { from, address?, dimension?, trip?}`（`UNBAN_ALL` 只有 `from`） |
| `MUTE_USER` | `/mute`，全体管理员广播 | `extraData: { from, channel, target, mins: number, dimension: "trip"\|"ip", trip?, address?}` |
| `UNMUTE_USER` | `/unmute`，全体管理员广播 | `extraData: { from, channel, target, address, trip: string\|null}` |
| `CHANNEL_ARE_LOCKED` / `CHANNEL_ARE_UNLOCKED` | 锁/解锁本频道，房内成员广播 | 无 extraData |
| `SITE_ARE_LOCKED` / `SITE_ARE_UNLOCKED` | 锁/解锁全站，全体成员广播 | 无 extraData |
| `GLOBAL_CIDR_CHECK_ON` / `GLOBAL_CIDR_CHECK_OFF` | `/ipcheck … global`，全体成员广播 | 无 extraData |
| `CHANNEL_CIDR_CHECK_ON` / `CHANNEL_CIDR_CHECK_OFF` | `/ipcheck … channel`，全体成员广播 | `extraData: { channel}` |

`warn` 的 code（全部现行值）：

| code | 含义 |
| --- | --- |
| `MALFORMED_COMMAND` | 命令不存在/系统命令名/权限不足/缺必填字段/参数格式错误（统一口径） |
| `RATE_LIMITED` | 频率超限（同一连接最多每 5 秒回一次） |
| `TOO_LARGE` | 消息或文本超长 |
| `BANNED` | 已被全域封禁（连接时或 join 时，随后断开） |
| `MUTED` | 被禁言中发言；`extraData: { time: number}` 为剩余禁言毫秒数（注意与顶层 `time` 时间戳不同） |
| `ALREADY_JOINED` | 重复 join（不断开） |
| `TRIP_KEY_INCOMPLETE` | `trip` 与 `key` 只带了一个（随后关闭） |
| `TRIP_RESERVED` | trip 为系统保留字（随后关闭） |
| `CHANNEL_NAME_INVALID` | 频道名不合法 |
| `NICKNAME_INVALID` | 昵称不合法 |
| `NICKNAME_DUPLICATE` | 同频道已有同名昵称（随后关闭） |
| `PASSWORD_TOO_SHORT` / `PASSWORD_TOO_LONG` | join 密码不在 8–256 字符（随后关闭） |
| `IP_NOT_ALLOWED` | CIDR 检查开启且 IP 不在豁免名单（随后关闭） |
| `CHANNEL_LOCKED` | 频道/全站已锁定且非成员（join 时随后关闭；锁房踢人时也发此 code） |
| `CHANNEL_LIMIT` | 聊天室数量达上限（随后关闭） |
| `USER_NOT_FOUND` | 本频道找不到指定昵称 |
| `WHISPER_SELF` / `INVITE_SELF` | 不能私聊/邀请自己 |
| `NO_LAST_WHISPER` | `/r` 无上一个私聊对象 |
| `KICKME_FAILED` / `KICKME_FORBIDDEN` | `/kickme` 目标不是自己 / 目标是 root |
| `ELEVATE_FAILED` | root 口令不正确或全站冷却中（不区分） |
| `PERMISSION_DENIED` | 越权操作（目标权限不低于自己、保留 trip、封回环/自己 IP 等） |
| `INVALID_TRIP` | 名单操作 trip 不合法或状态不对（已是成员/不是成员等） |
| `CONFIG_SAVE_FAILED` | 名单变更保存配置失败，操作已回滚 |
| `IP_INVALID` | IP 格式不合法（`banip`/`unban`） |
| `MUTE_TOO_LONG` | 禁言超过 43200 分钟 |
| `USER_NOT_MUTED` | `/unmute` 目标当前未被禁言 |
| `BROADCAST_EMPTY` | 广播文本为空 |
| `CHANNEL_ALREADY_LOCKED` / `CHANNEL_ALREADY_UNLOCKED` | 频道已锁定/未锁定 |
| `SITE_ALREADY_LOCKED` / `SITE_ALREADY_UNLOCKED` | 全站已锁定/未锁定 |
| `RELOAD_FAILED` | 热重载失败，旧代码旧配置继续运行 |
| `SESSION_EXPIRED` | 配置变更（盐轮换等）使登录失效，随后断开，需重新 join |
| `SERVER_ERROR` | 服务器内部错误；`extraData: { id: string}` 为错误 ID，可报给管理员查日志 |

### `infoInvalid`

`join` 带 `trip`+`key` 但校验失败（昵称/trip/key 格式或 key 不匹配）时回复，随后服务器关闭连接。只有 `cmd` 与 `time`，不区分失败原因。客户端收到后应清除本地保存的 trip/key，改用密码重新 join。
