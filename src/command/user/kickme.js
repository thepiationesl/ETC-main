// 当网络出现故障时，socket 可能卡在某个聊天室里，用户可以拿着这个命令踢自己出去。
export async function run(hazel, core, hold, socket, data) {
  // 先检查昵称
  if (!core.verifyNickname(data.nick)) {
    core.replyWarn('NICKNAME_INVALID', '昵称应当仅由汉字、字母、数字和不超过 3 个的特殊字符（_-+.:;）组成，而且不能太长。', socket);
    return;
  }

  // 查找目标用户
  let targetSocket = core.findSocket({ channel: socket.channel, nick: data.nick });

  // 如果目标用户不存在
  if (targetSocket.length < 1) {
    core.replyWarn('USER_NOT_FOUND', '在这个聊天室找不到您指定的用户。', socket);
    return;
  }

  // 按理说，目标用户只有一个
  [targetSocket] = targetSocket;

  // 禁止踢 root（level>=10），避免同 trip 的 root 互相踢下线
  if ((targetSocket.level || 0) >= 10) {
    core.replyWarn('KICKME_FORBIDDEN', '不能断开 root 用户的连接；如该连接确已失效，请联系管理员处理。', socket);
    core.archive('KME', socket, data.nick);
    return;
  }

  // 目标确为“自己”的判定：
  // - trip 路径：双方 trip 相同（6 位）即同一身份，与 IP 无关；
  // - 同 IP 路径：仅当双方都无 trip 时才允许。只要任一方有 trip，
  //   同 IP（NAT/共享出口）不足以证明是同一个人，否则同 IP 的
  //   匿名用户能踢掉带 trip 的用户、或反之。
  if ((() => {
    if (typeof targetSocket.trip == 'string' && typeof socket.trip == 'string') {
      if ((socket.trip === targetSocket.trip) && socket.trip.length === 6) { return true; }
    }
    if (targetSocket.remoteAddress === socket.remoteAddress &&
        typeof targetSocket.trip != 'string' && typeof socket.trip != 'string') {
      return true;
    }
    return false;
  })()) {
    // 踢自己出去
    core.replyInfo('KICKED_BY_SELF', '您已经被您自己断开连接，如果不是您自己执行的操作，请重新加入并通知管理员。', targetSocket);
    core.replyInfo('KICKED', '已将 ' + targetSocket.nick + ' 断开连接。', socket, { nick: targetSocket.nick });
    targetSocket.terminate();
  } else {
    core.replyWarn('KICKME_FAILED', '您指定的用户可能不是您自己。', socket);
  }

  // 写入存档
  core.archive('KME', socket, data.nick);
}

// 用户通过 /kickme nick 的方式执行命令
export async function execByChat(hazel, core, hold, socket, line) {
  let targetNick = line.slice(8).trim();

  // 验证输入的昵称
  if (!core.verifyNickname(targetNick)) {
    core.replyMalformedCommand(socket);
    return;
  }

  // 执行命令
  await run(hazel, core, hold, socket, { nick: targetNick });
}

export const name = 'kickme';
export const requiredLevel = 1;
export const requiredData = ['nick'];
export const moduleType = 'ws-command';
