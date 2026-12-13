// 解封全部 IP 地址与识别码（trip）
export async function run(hazel, core, hold, socket, data) {
  // 清空 IP 与 trip 两份封禁名单
  hold.bannedIPlist = [];
  if (hold.bannedTrips instanceof Set) {
    hold.bannedTrips.clear();
  } else {
    hold.bannedTrips = new Set();
  }

  // 通知全部管理员（文案写明 IP 与 trip 都已解封）
  core.broadcastInfo(
    'UNBAN_ALL',
    socket.nick + ' 解封了全部 IP 地址与识别码（trip）。',
    core.findSocketByLevel(core.config.level.admin),
    { from: socket.nick }
  );

  // 写入存档
  core.archive('UBA', socket, '');
}

// 通过 /unbanall 命令解封全部 IP 地址与识别码。
// 无参破坏性命令：斜杠形式必须与 '/unbanall' 严格相等，
// 带任何多余字符（含尾随空格）都拒绝，防误触/误解析。
export async function execByChat(hazel, core, hold, socket, line) {
  if (line !== '/unbanall') {
    core.replyMalformedCommand(socket);
    return;
  }
  await run(hazel, core, hold, socket);
}

export const name = 'unbanall';
export const requiredLevel = 4;
export const requiredData = [];
export const moduleType = 'ws-command';
