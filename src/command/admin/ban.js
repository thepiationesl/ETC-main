// 管理员封禁聊天室中某人
//
// 默认策略：目标有识别码（trip）时按 trip 封禁（hold.bannedTrips，
// 同 trip 连接全部断开，不封其 IP，避免误伤同 NAT 的其他人）；
// 匿名（无 trip）才按 IP 封禁（hold.bannedIPlist，同 IP 连接全部断开）。
// 解封走 /unban <IP|trip>，/unbanall 清空 IP 与 trip 两份名单。

// 判断 socket 是否带有可封禁的 trip（格式合法且非系统保留字）
function bannableTrip(core, socket) {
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

  const trip = bannableTrip(core, targetSocket);

  if (trip !== null) {
    // 按 trip 封禁。层级保护扩展到同 trip 集合：同 trip 上只要有
    // 权限不低于自己的在线用户（含自己同 trip 的连接）就拒绝。
    let sameTripSockets = core.findSocketTiny('trip', trip);
    if (targetSocket.level >= socket.level ||
        sameTripSockets.some((sameTripSocket) => sameTripSocket.level >= socket.level)) {
      core.replyWarn('PERMISSION_DENIED', '越权操作：不能封禁权限不低于您的用户。', socket);
      return;
    }

    if (!(hold.bannedTrips instanceof Set)) { hold.bannedTrips = new Set(); }
    hold.bannedTrips.add(trip);

    // 强制退出同 trip 的全部连接
    sameTripSockets.forEach((sameTripSocket) => {
      sameTripSocket.terminate();
    });

    // 通知全部管理员（文案写明按 trip 封禁、未封 IP）
    core.broadcastInfo(
      'BAN_USER',
      socket.nick + ' 在 ' + socket.channel + ' 封禁了 ' + targetSocket.nick +
        ' 的识别码 `' + trip + '`（按 trip 封禁，同 trip 连接已全部断开；未封禁其 IP）。',
      core.findSocketByLevel(core.config.level.admin),
      { from: socket.nick, channel: socket.channel, target: targetSocket.nick, trip, dimension: 'trip' }
    );

    // 写入存档
    core.archive('BAN', socket, targetSocket.nick + ' trip:' + trip);
    return;
  }

  // 匿名用户：按 IP 封禁。层级保护：同 IP 上只要有权限不低于自己的
  // 在线用户（含自己）就拒绝。
  let sameIpSockets = core.findSocketTiny('remoteAddress', targetSocket.remoteAddress);
  if (targetSocket.level >= socket.level || sameIpSockets.some((sameIpSocket) => sameIpSocket.level >= socket.level)) {
    core.replyWarn('PERMISSION_DENIED', '越权操作：不能封禁权限不低于您的用户。', socket);
    return;
  }

  // 封禁该用户的 IP（去重，不重复写入）
  if (!Array.isArray(hold.bannedIPlist)) { hold.bannedIPlist = []; }
  if (!hold.bannedIPlist.includes(targetSocket.remoteAddress)) {
    hold.bannedIPlist.push(targetSocket.remoteAddress);
  }

  // 强制退出该 IP 上的全部用户（此时已确认其权限都低于自己）
  sameIpSockets.forEach((sameIpSocket) => {
    sameIpSocket.terminate();
  });

  // 通知全部管理员（文案写明无 trip、按 IP 封禁）
  core.broadcastInfo(
    'BAN_USER',
    socket.nick + ' 在 ' + socket.channel + ' 封禁了 ' + targetSocket.nick +
      '（无识别码，按 IP 封禁），目标 IP 地址为 `' + targetSocket.remoteAddress + '`。',
    core.findSocketByLevel(core.config.level.admin),
    { from: socket.nick, channel: socket.channel, target: targetSocket.nick, ip: targetSocket.remoteAddress, dimension: 'ip' }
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
