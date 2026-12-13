// 用于处理用户断开连接
export async function run(hazel, core, hold) {
  // 幂等：同一 socket 重复调用（close 事件 + 手动调用等）只清理/广播/存档一次。
  // channel 不存在、socketList 缺失、invisible 等情况都不抛错，
  // 且无论如何都会把 socket 从 socketList 里摘掉并清掉 socket.channel。
  core.removeSocket = function (socket) {
    if (!socket || typeof socket !== 'object') { return; }
    if (socket.__etcRemoved) {
      try { socket.terminate(); } catch (ignored) { /* 忽略 */ }
      return;
    }
    socket.__etcRemoved = true;

    const channelName = (typeof socket.channel === 'string') ? socket.channel : undefined;
    const wasInvisible = socket.isInvisible === true;

    try {
      if (channelName !== undefined && hold.channel instanceof Map) {
        const channel = hold.channel.get(channelName);
        if (channel && channel.socketList && typeof channel.socketList.delete === 'function') {
          // 先摘掉自己再广播，onlineRemove 只发给还留在房间里的人
          // （invisible 也必须摘掉，否则 socketList 会一直留着死连接）
          const wasInList = channel.socketList.delete(socket);
          if (channel.socketList.size === 0) {
            hold.channel.delete(channelName);
          } else if (wasInList && !wasInvisible) {
            try {
              core.broadcast({
                cmd: 'onlineRemove',
                nick: socket.nick,
                trip: socket.trip || ' ',
                level: socket.level,
                utype: socket.permission,
                channel: channelName,
              }, channel.socketList);
            } catch (error) {
              hazel.emit('error', error, socket);
            }
          }
        }
        // channel 不存在时静默跳过广播/清理，不抛错

        if (!wasInvisible) {
          // 写入存档（archive 需要 socket.channel，所以在清掉它之前写）
          try {
            core.archive('LEF', socket, '');
          } catch (error) {
            hazel.emit('error', error, socket);
          }
        }
      }
    } finally {
      socket.channel = undefined;
      try { socket.terminate(); } catch (ignored) { /* 忽略 */ }
    }
  }
}

export const priority = 32;
