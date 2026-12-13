// 解锁房间
export async function run(hazel, core, hold, socket, data) {
  // 检查房间是否已经被锁定（频道不存在时同样拒绝，不抛错）
  let channel = hold.channel.get(socket.channel);
  if (!channel) {
    core.replyMalformedCommand(socket);
    return;
  }
  if (!channel.isLocked) {
    core.replyWarn('CHANNEL_ALREADY_UNLOCKED', '房间未锁定', socket);
    return;
  }

  // 解锁房间
  channel.isLocked = false;

  // 向房间内所有成员广播锁定消息
  core.broadcastInfo('CHANNEL_ARE_UNLOCKED', '已解锁本聊天室', core.findSocketByLevel(core.config.level.member, channel.socketList));

  // 写入存档
  core.archive('ULR', socket, '');
}

// 通过 /unlockroom 命令解锁房间。
// 无参命令：斜杠形式必须与 '/unlockroom' 严格相等，
// 带任何多余字符（含尾随空格）都拒绝，防误触/误解析。
export async function execByChat(hazel, core, hold, socket, line) {
  if (line !== '/unlockroom') {
    core.replyMalformedCommand(socket);
    return;
  }
  await run(hazel, core, hold, socket);
}

export const name = 'unlockroom';
export const requiredLevel = 4;
export const requiredData = [];
export const moduleType = 'ws-command';
