// 判断一个 socket 现在是否可以发言
export async function run(hazel, core, hold) {
  core.canSpeak = function (socket) {
    if (!socket || !(hold.muteUntil instanceof Map)) { return true; }

    // 检查用户是否被禁言
    if (hold.muteUntil.has(socket.remoteAddress)) {
      let muteUntil = hold.muteUntil.get(socket.remoteAddress);
      // 禁言记录损坏（非数字）或已过期：移除并放行
      if (!Number.isFinite(muteUntil) || muteUntil <= Date.now()) {
        hold.muteUntil.delete(socket.remoteAddress);
      } else {
        // 否则禁止发言
        // 发送禁言提示
        let time = muteUntil - Date.now();
        core.replyWarn(
          'MUTED',
          '您已经被管理员禁言，将于 ' + Math.max(1, Math.ceil(time / 60000)) + ' 分钟后解除禁言。',
          socket,
          { time }
        );

        // 频率计数器计数
        if (typeof core.checkAddress === 'function') {
          core.checkAddress(socket.remoteAddress, 5);
        }
        return false;
      }
    }

    return true;
  }
}

export const priority = 16;
