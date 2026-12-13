// 解除某用户的禁言（IP 与 trip 两份记录双删）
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

  if (!(hold.muteUntil instanceof Map)) { hold.muteUntil = new Map(); }
  if (!(hold.mutedTrips instanceof Map)) { hold.mutedTrips = new Map(); }

  const now = Date.now();
  const trip = (typeof targetSocket.trip === 'string' && targetSocket.trip !== '')
    ? targetSocket.trip : null;

  // IP / trip 任一处于禁言中即视为被禁言；过期或损坏的记录顺手清掉
  let muted = false;
  const ipUntil = hold.muteUntil.get(targetSocket.remoteAddress);
  if (Number.isFinite(ipUntil) && ipUntil > now) {
    muted = true;
  } else if (hold.muteUntil.has(targetSocket.remoteAddress)) {
    hold.muteUntil.delete(targetSocket.remoteAddress);
  }
  if (trip !== null) {
    const tripUntil = hold.mutedTrips.get(trip);
    if (Number.isFinite(tripUntil) && tripUntil > now) {
      muted = true;
    } else if (hold.mutedTrips.has(trip)) {
      hold.mutedTrips.delete(trip);
    }
  }

  if (!muted) {
    core.replyWarn('USER_NOT_MUTED', '该用户当前未被禁言。', socket);
    return;
  }

  // 双删：IP 记录与 trip 记录都解除
  hold.muteUntil.delete(targetSocket.remoteAddress);
  if (trip !== null) { hold.mutedTrips.delete(trip); }

  // 通知全部管理员
  core.broadcastInfo(
    'UNMUTE_USER',
    socket.nick + ' 在 ' + socket.channel + ' 解除了 ' + targetSocket.nick + ' 的禁言' +
      (trip !== null
        ? '（识别码 `' + trip + '` 与 IP 地址 `' + targetSocket.remoteAddress + '` 的禁言记录均已解除）。'
        : '，IP 地址 `' + targetSocket.remoteAddress + '`。'),
    core.findSocketByLevel(core.config.level.admin),
    { from: socket.nick, channel: socket.channel, target: targetSocket.nick, address: targetSocket.remoteAddress, trip }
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
