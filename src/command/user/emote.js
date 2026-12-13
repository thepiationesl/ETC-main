// 用于处理用户发送的 @nick xxx 消息

// 广播一条 emote。type/from/level/utype/member/admin 与 chat 对齐：
// 前端按 type 区分 emote/info 样式、按 level/utype 派生身份色，
// from 供点击昵称封禁等结构化操作取值（不再从文本里猜发送者）。
function broadcastEmote(core, hold, socket, text) {
  const payload = {
    cmd: 'info',
    code: 'EMOTE',
    type: 'emote',
    from: socket.nick,
    nick: socket.nick,
    level: socket.level,
    utype: socket.permission,
    color: socket.color || null,
    member: (socket.level >= core.config.level.member),
    admin: (socket.level >= core.config.level.admin),
    text: '@' + socket.nick + ' ' + text
  };
  if (typeof socket.trip == 'string') {
    payload.trip = socket.trip;
  }
  core.broadcast(payload, hold.channel.get(socket.channel).socketList);
}
export async function run(hazel, core, hold, socket, data) {
  // 频率限制器计数
  core.checkAddress(socket.remoteAddress, 2);

  // 检查用户是否可以发送消息
  if (!core.canSpeak(socket)) {
    return;
  }

  // 如果是超长消息，进行频率限制
  if (data.text.length > 32) {
    core.checkAddress(socket.remoteAddress, 12);
  }

  // 去除首尾空格
  data.text = data.text.trim();

  // 如果是空消息，不处理
  if (data.text.length == 0) { return; }

  // 在聊天室广播消息
  broadcastEmote(core, hold, socket, data.text);

  // 记录 stats
  core.increaseState('messages-sent');

  // 写入存档
  core.archive('EMO', socket, data.text);
}

// 用户使用 /me 发送的状态消息
export async function execByChat(hazel, core, hold, socket, line) {
  // 从用户的输入中提取出消息内容
  line = line.slice(4).trim();

  // 如果是超长消息，进行频率限制
  if (line.length > 128) {
    core.checkAddress(socket.remoteAddress, 12);
  }

  // 如果是空消息，返回命令格式错误
  if (line.length == 0) {
    core.replyMalformedCommand(socket);
    return;
  }

  // 在聊天室广播消息
  broadcastEmote(core, hold, socket, line);

  // 记录 stats
  core.increaseState('messages-sent');

  // 写入存档
  core.archive('EMO', socket, line);
}

export const name = 'me';
export const requiredLevel = 1;
export const requiredData = ['text'];
export const moduleType = 'ws-command';
