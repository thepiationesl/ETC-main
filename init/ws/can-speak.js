// 判断一个 socket 现在是否可以发言
//
// 禁言有 IP（hold.muteUntil）与 trip（hold.mutedTrips）两个维度，
// 任一命中（未过期）即禁言；剩余时间取两者中较晚解禁的那个。
export async function run(hazel, core, hold) {
  core.canSpeak = function (socket) {
    if (!socket) { return true; }

    const now = Date.now();
    let latestUntil = 0;

    // 检查 IP 维度的禁言记录
    if (hold.muteUntil instanceof Map && hold.muteUntil.has(socket.remoteAddress)) {
      const ipUntil = hold.muteUntil.get(socket.remoteAddress);
      if (!Number.isFinite(ipUntil) || ipUntil <= now) {
        // 记录损坏（非数字）或已过期：移除
        hold.muteUntil.delete(socket.remoteAddress);
      } else if (ipUntil > latestUntil) {
        latestUntil = ipUntil;
      }
    }

    // 检查 trip 维度的禁言记录
    if (hold.mutedTrips instanceof Map &&
        typeof socket.trip === 'string' && socket.trip !== '' &&
        hold.mutedTrips.has(socket.trip)) {
      const tripUntil = hold.mutedTrips.get(socket.trip);
      if (!Number.isFinite(tripUntil) || tripUntil <= now) {
        hold.mutedTrips.delete(socket.trip);
      } else if (tripUntil > latestUntil) {
        latestUntil = tripUntil;
      }
    }

    if (latestUntil > now) {
      // 发送禁言提示
      let time = latestUntil - now;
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

    return true;
  }
}

export const priority = 16;
