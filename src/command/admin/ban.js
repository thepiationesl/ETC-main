// 管理员封禁聊天室中某人的 IP
export async function run(hazel, core, hold, socket, data) {
  // 检查昵称
  if (!core.verifyNickname(data.nick)) {
    core.replyWarn('NICKNAME_INVALID', '昵称应当仅由汉字、字母、数字和不超过 3 个的特殊字符（_-+.:;）组成，而且不能太长。', socket);
    return;
  }

  // 查找目标用户
  let [targetSocket] = core.findSocket({ channel: socket.channel, nick: data.nick });

  // 如果目标用户不存在
  if (!targetSocket) {
    core.replyWarn('USER_NOT_FOUND', '在这个聊天室找不到您指定的用户。', socket);
    return;
  }

  // 层级保护：不得封禁权限不低于自己的用户；
  // 封禁按 IP 生效，同 IP 上只要有权限不低于自己的在线用户（含自己）就拒绝
  let sameIpSockets = core.findSocketTiny('remoteAddress', targetSocket.remoteAddress);
  if (targetSocket.level >= socket.level || sameIpSockets.some((sameIpSocket) => sameIpSocket.level >= socket.level)) {
    core.replyWarn('PERMISSION_DENIED', '越权操作：不能封禁权限不低于您的用户。', socket);
    return;
  }

  // 封禁该用户的 IP（去重，不重复写入）
  if (!hold.bannedIPlist.includes(targetSocket.remoteAddress)) {
    hold.bannedIPlist.push(targetSocket.remoteAddress);
  }

  // 强制退出该 IP 上的全部用户（此时已确认其权限都低于自己）
  sameIpSockets.forEach((sameIpSocket) => {
    sameIpSocket.terminate();
  });

  // 通知全部管理员
  core.broadcastInfo(
    'BAN_USER',
    socket.nick + ' 在 ' + socket.channel + ' 封禁了 ' + targetSocket.nick + '，目标 IP 地址为 `' + targetSocket.remoteAddress + '`。',
    core.findSocketByLevel(4),
    { from: socket.nick, channel: socket.channel, target: targetSocket.nick, ip: targetSocket.remoteAddress }
  );

  // 写入存档
  core.archive('BAN', socket, targetSocket.nick);
}

// 通过 /ban <nick> 命令封禁某人
export async function execByChat(hazel, core, hold, socket, line) {
  let nick = line.slice(4).trim();

  // 检查昵称
  if (!core.verifyNickname(nick)) {
    core.replyMalformedCommand(socket);
    return;
  }

  // 运行命令
  await run(hazel, core, hold, socket, { nick });
}

export const name = 'ban';
export const requiredLevel = 4;
export const requiredData = ['nick'];
export const moduleType = 'ws-command';
