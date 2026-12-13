// 禁言某用户
//
// 与 ban 同一默认策略：目标有识别码（trip）时按 trip 禁言
// （hold.mutedTrips: trip -> 解禁时间戳），匿名才按 IP 禁言
// （hold.muteUntil: IP -> 解禁时间戳）。can-speak 任一命中即禁言，
// unmute 双删。

// 禁言时长上限（分钟），即 30 天
const MAX_MUTE_MINS = 43200;

// 判断 socket 是否带有可禁言的 trip（格式合法且非系统保留字）
function mutableTrip(core, socket) {
  const trip = socket && socket.trip;
  if (typeof trip !== 'string' || trip === '') { return null; }
  const formatOk = (typeof core.verifyTrip === 'function')
    ? core.verifyTrip(trip)
    : /^[a-zA-Z0-9+/]{6}$/.test(trip);
  if (!formatOk) { return null; }
  const reserved = (typeof core.isReservedTrip === 'function')
    ? core.isReservedTrip(trip)
    : (trip === '/ROOT/' || trip === '/Time/' || trip === 'BODCST');
  return reserved ? null : trip;
}

export async function run(hazel, core, hold, socket, data) {
  let muteMins = parseInt(data.mins);

  // 如果 mins 不是整数
  if (Number.isNaN(muteMins) || muteMins.toString() !== data.mins) {
    core.replyMalformedCommand(socket);
    return;
  }

  // 禁言时长下限 1 分钟（0 分钟等于没禁言，直接拒绝）
  if (muteMins < 1) {
    core.replyMalformedCommand(socket);
    return;
  }

  // 如果 mins 超过上限
  if (muteMins > MAX_MUTE_MINS) {
    core.replyWarn('MUTE_TOO_LONG', '禁言时长不能超过 ' + MAX_MUTE_MINS + ' 分钟（30 天）。', socket);
    return;
  }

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

  const until = Date.now() + (muteMins * 60 * 1000);
  const trip = mutableTrip(core, targetSocket);

  if (trip !== null) {
    // 按 trip 禁言。层级保护扩展到同 trip 集合：同 trip 上有权限
    // 不低于自己的其他在线用户时拒绝。调用者本人不计入（与 IP
    // 路径一致，否则同 trip/NAT 下管理员永远无法禁言）；注意同
    // trip 时调用者自己也会被一并禁言，解禁走 unmute（不查 canSpeak）。
    let sameTripSockets = core.findSocketTiny('trip', trip);
    if (targetSocket.level >= socket.level ||
        sameTripSockets.some((sameTripSocket) => sameTripSocket !== socket && sameTripSocket.level >= socket.level)) {
      core.replyWarn('PERMISSION_DENIED', '越权操作：不能禁言权限不低于您的用户。', socket);
      return;
    }

    if (!(hold.mutedTrips instanceof Map)) { hold.mutedTrips = new Map(); }
    hold.mutedTrips.set(trip, until);

    // 通知全部管理员（文案写明按 trip 禁言）
    core.broadcastInfo(
      'MUTE_USER',
      socket.nick + ' 在 ' + socket.channel + ' 禁言了 ' + targetSocket.nick +
        '，时长 ' + muteMins + ' 分钟，识别码 `' + trip + '`（按 trip 禁言）。',
      core.findSocketByLevel(core.config.level.admin),
      { from: socket.nick, channel: socket.channel, target: targetSocket.nick, mins: muteMins, trip, dimension: 'trip' }
    );

    // 写入存档
    core.archive('MUT', socket, targetSocket.nick + ' ' + muteMins + ' trip:' + trip);
    return;
  }

  // 匿名用户：按 IP 禁言。层级保护：同 IP 上只要有权限不低于自己的
  // 其他在线用户就拒绝；调用者本人不计入（理由同上）。
  let sameIpSockets = core.findSocketTiny('remoteAddress', targetSocket.remoteAddress);
  if (targetSocket.level >= socket.level || sameIpSockets.some((sameIpSocket) => sameIpSocket !== socket && sameIpSocket.level >= socket.level)) {
    core.replyWarn('PERMISSION_DENIED', '越权操作：不能禁言权限不低于您的用户。', socket);
    return;
  }

  // 记录禁言时间
  if (!(hold.muteUntil instanceof Map)) { hold.muteUntil = new Map(); }
  hold.muteUntil.set(targetSocket.remoteAddress, until);

  // 通知全部管理员（文案写明无 trip、按 IP 禁言）
  core.broadcastInfo(
    'MUTE_USER',
    socket.nick + ' 在 ' + socket.channel + ' 禁言了 ' + targetSocket.nick +
      '，时长 ' + muteMins + ' 分钟（无识别码，按 IP 禁言），IP 地址 `' + targetSocket.remoteAddress + '`。',
    core.findSocketByLevel(core.config.level.admin),
    { from: socket.nick, channel: socket.channel, target: targetSocket.nick, mins: muteMins, address: targetSocket.remoteAddress, dimension: 'ip' }
  );

  // 写入存档
  core.archive('MUT', socket, targetSocket.nick + ' ' + muteMins);
}

// 使用 /mute <nick> <mins> 命令禁言某用户
export async function execByChat(hazel, core, hold, socket, line) {
  let [nick, mins] = core.splitArgs(line.slice(5));

  // 检查昵称是否正确
  if (!nick) {
    core.replyMalformedCommand(socket);
    return;
  }

  if (!core.verifyNickname(nick)) {
    core.replyMalformedCommand(socket);
    return;
  }

  // 未指定时间默认为 10 分钟
  if (!mins) {
    mins = '10';
  }

  // 运行命令
  await run(hazel, core, hold, socket, { nick, mins });
}

export const name = 'mute';
export const requiredLevel = 4;
export const requiredData = ['nick', 'mins'];
export const moduleType = 'ws-command';
