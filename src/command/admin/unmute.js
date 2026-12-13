// 解除某用户的禁言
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

  // 检查该用户当前 IP 是否处于禁言中
  let muteUntil = hold.muteUntil.get(targetSocket.remoteAddress);
  if (!muteUntil || muteUntil <= Date.now()) {
    hold.muteUntil.delete(targetSocket.remoteAddress);
    core.replyWarn('USER_NOT_MUTED', '该用户当前未被禁言。', socket);
    return;
  }

  // 解除该 IP 的禁言
  hold.muteUntil.delete(targetSocket.remoteAddress);

  // 通知全部管理员
  core.broadcastInfo(
    'UNMUTE_USER',
    socket.nick + ' 在 ' + socket.channel + ' 解除了 ' + targetSocket.nick + ' 的禁言，IP 地址 `' + targetSocket.remoteAddress + '`。',
    core.findSocketByLevel(4),
    { from: socket.nick, channel: socket.channel, target: targetSocket.nick, address: targetSocket.remoteAddress }
  );

  // 写入存档
  core.archive('UNM', socket, targetSocket.nick);
}

// 使用 /unmute <nick> 命令解除某用户的禁言
export async function execByChat(hazel, core, hold, socket, line) {
  let nick = line.slice(7).trim();

  // 检查昵称
  if (!core.verifyNickname(nick)) {
    core.replyMalformedCommand(socket);
    return;
  }

  // 运行命令
  await run(hazel, core, hold, socket, { nick });
}

export const name = 'unmute';
export const requiredLevel = 4;
export const requiredData = ['nick'];
export const moduleType = 'ws-command';
