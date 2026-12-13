// 解锁全站
export async function run(hazel, core, hold, socket, data) {
  // 检查全站是否已经被锁定
  if (!hold.lockAllChannels) {
    core.replyWarn('SITE_ALREADY_UNLOCKED', '全部房间未被锁定', socket);
    return;
  }

  // 解锁全部聊天室
  hold.lockAllChannels = false;

  // 向所有成员广播解锁消息
  core.broadcastInfo(
    'SITE_ARE_UNLOCKED', '全部聊天室已解锁',
    core.findSocketByLevel(core.config.level.member)
  );

  // 写入存档
  core.archive('ULS', socket, '');
}

// 通过 /unlocksite 命令解锁全部房间。
// 无参命令：斜杠形式必须与 '/unlocksite' 严格相等，
// 带任何多余字符（含尾随空格）都拒绝，防误触/误解析。
export async function execByChat(hazel, core, hold, socket, line) {
  if (line !== '/unlocksite') {
    core.replyMalformedCommand(socket);
    return;
  }
  await run(hazel, core, hold, socket);
}

export const name = 'unlocksite';
export const requiredLevel = 4;
export const requiredData = [];
export const moduleType = 'ws-command';
