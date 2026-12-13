// /help 命令（借鉴 hack.chat 的 /help）：按调用者等级列出可用斜杠命令。
//
// 协议：聊天框发 /help（或 WS { cmd: 'help' }），服务器只回给调用者一条
//   { cmd: 'info', code: 'HELP', text, extraData: { commands }, time }
// text 为 Markdown 列表（每行一条：用法 — 中文说明）；
// extraData.commands 为结构化同表：[{ name, usage, description, requiredLevel }]，
// 前端可直接渲染。绝不广播。
//
// 命令表与现有斜杠命令对齐：原 24 条 execByChat 命令 + 本命令共 25 条。
// requiredLevel 以 hazel 实际加载到的命令为准，且只列当前实际
// 加载成功、仍支持 execByChat、且调用者等级够用的命令；未加载
// 的命令一律不列（表内 requiredLevel 仅作排序/文档参考），
// 避免帮助里出现用不了或已下线的命令。
const COMMANDS = [
  // 普通用户（level 1）
  { name: 'help', requiredLevel: 1, usage: '/help', description: '查看可用命令' },
  { name: 'me', requiredLevel: 1, usage: '/me <动作>', description: '发送状态消息' },
  { name: 'w', requiredLevel: 1, usage: '/w <昵称> <消息>', description: '私聊指定用户' },
  { name: 'r', requiredLevel: 1, usage: '/r <消息>', description: '回复上一个私聊对象' },
  { name: 'kickme', requiredLevel: 1, usage: '/kickme <昵称>', description: '断开同 IP/trip 的指定连接（踢掉卡住的自己）' },
  { name: 'elevate', requiredLevel: 1, usage: '/elevate <口令>', description: '使用 root 口令提权' },
  // 成员（level 2）
  { name: 'stats', requiredLevel: 2, usage: '/stats', description: '查看服务器运行状态' },
  // 管理员（level 4）
  { name: 'ban', requiredLevel: 4, usage: '/ban <昵称>', description: '封禁该用户并踢出（有识别码按 trip、无识别码按 IP）' },
  { name: 'banip', requiredLevel: 4, usage: '/banip <IP>', description: '封禁指定 IP' },
  { name: 'broadcast', requiredLevel: 4, usage: '/broadcast <消息>', description: '向全站在线用户广播' },
  { name: 'ipcheck', requiredLevel: 4, usage: '/ipcheck <on|off> [global|channel]', description: '开关 CIDR 检查（默认 global）' },
  { name: 'lockroom', requiredLevel: 4, usage: '/lockroom [kick|no-kick]', description: '锁定本聊天室（默认 kick）' },
  { name: 'locksite', requiredLevel: 4, usage: '/locksite [kick|no-kick]', description: '锁定全站（默认 kick）' },
  { name: 'addmem', requiredLevel: 4, usage: '/addmem <trip>', description: '添加成员' },
  { name: 'delmem', requiredLevel: 4, usage: '/delmem <trip>', description: '移除成员' },
  { name: 'mute', requiredLevel: 4, usage: '/mute <昵称> [分钟]', description: '禁言指定用户（默认 10 分钟）' },
  { name: 'roomlist', requiredLevel: 4, usage: '/roomlist', description: '查看全部房间与房间内用户' },
  { name: 'unban', requiredLevel: 4, usage: '/unban <IP|trip>', description: '解封指定 IP 或识别码' },
  { name: 'unbanall', requiredLevel: 4, usage: '/unbanall', description: '解封全部 IP 与识别码' },
  { name: 'unlockroom', requiredLevel: 4, usage: '/unlockroom', description: '解锁本聊天室' },
  { name: 'unlocksite', requiredLevel: 4, usage: '/unlocksite', description: '解锁全站' },
  { name: 'unmute', requiredLevel: 4, usage: '/unmute <昵称>', description: '解除指定用户禁言' },
  // root（level 10）
  { name: 'addadmin', requiredLevel: 10, usage: '/addadmin <trip>', description: '添加管理员' },
  { name: 'deladmin', requiredLevel: 10, usage: '/deladmin <trip>', description: '移除管理员' },
  { name: 'reload', requiredLevel: 10, usage: '/reload', description: '重载服务器代码' },
];

export async function run(hazel, core, hold, socket, data) {
  // 频率限制器计数
  core.checkAddress(socket.remoteAddress, 2);

  const socketLevel = Number.isFinite(socket.level) ? socket.level : 0;
  const commands = [];
  for (const entry of COMMANDS) {
    // 以实际加载的命令为准：未加载/不支持斜杠调用的不列，
    // requiredLevel 取实际加载值。
    const loaded = (hazel.loadedFunctions &&
        typeof hazel.loadedFunctions.get === 'function')
      ? hazel.loadedFunctions.get(entry.name)
      : undefined;
    if (!loaded) { continue; }
    if (loaded.moduleType !== 'ws-command' ||
        typeof loaded.execByChat !== 'function') { continue; }
    let requiredLevel = entry.requiredLevel;
    if (Number.isFinite(loaded.requiredLevel)) {
      requiredLevel = loaded.requiredLevel;
    }
    if (requiredLevel > socketLevel) { continue; }
    commands.push({
      name: entry.name,
      usage: entry.usage,
      description: entry.description,
      requiredLevel,
    });
  }

  const text = '### 可用命令\n' + commands
    .map((command) => '- `' + command.usage + '` — ' + command.description)
    .join('\n');

  // 只回给调用者（info 形式），不要广播
  core.replyInfo('HELP', text, socket, { commands });
}

// 用户使用 /help 查看可用命令。
// 无参命令：斜杠形式必须与 '/help' 严格相等，
// 带任何多余字符（含尾随空格）都拒绝，防误触/误解析。
export async function execByChat(hazel, core, hold, socket, line) {
  if (line !== '/help') {
    core.replyMalformedCommand(socket);
    return;
  }
  await run(hazel, core, hold, socket);
}

export const name = 'help';
export const requiredLevel = 1;
export const requiredData = [];
export const moduleType = 'ws-command';
