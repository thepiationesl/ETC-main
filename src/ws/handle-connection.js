// 用于处理新的 WebSocket 连接

// 未 join（socket.channel 未被设置）的连接最长存活时间，超时 terminate，
// 防止只连不 join 的连接长期占着并发名额。
const JOIN_DEADLINE_MS = 60000;

// per-socket 令牌桶：控制帧（ping+pong 合并）容量 20、回填 0.5/s——
// 正常心跳 16s 一轮 pong 远低于此，洪泛则很快耗尽被 terminate；
// 数据帧容量 60、回填 20/s，挡住单连接帧洪泛打爆 handleData。
const CONTROL_BUCKET_CAPACITY = 20;
const CONTROL_BUCKET_REFILL_PER_SEC = 0.5;
const DATA_BUCKET_CAPACITY = 60;
const DATA_BUCKET_REFILL_PER_SEC = 20;

function makeTokenBucket(capacity, refillPerSec) {
  let tokens = capacity;
  let lastRefillAt = Date.now();
  return function tryConsume() {
    const now = Date.now();
    const elapsedSec = Math.max(0, now - lastRefillAt) / 1000;
    lastRefillAt = now;
    tokens = Math.min(capacity, tokens + elapsedSec * refillPerSec);
    if (tokens < 1) { return false; }
    tokens -= 1;
    return true;
  };
}

export async function run(hazel, core, hold, socket, request) {
  const mainConfig = hazel.mainConfig || {};
  let releaseConnection = null;
  let joinTimer = null;
  let cleanedUp = false;

  // close 清理只跑一次：清 join 定时器、移出频道、递减连接计数。
  // 计数递减放在 finally 里，removeSocket 抛错也不会漏减。
  function cleanup() {
    if (cleanedUp) { return; }
    cleanedUp = true;
    if (joinTimer) {
      clearTimeout(joinTimer);
      joinTimer = null;
    }
    try {
      if (typeof core.removeSocket === 'function') {
        core.removeSocket(socket);
      }
    } catch (error) {
      try { hazel.emit('error', error, socket); } catch (ignored) { /* 忽略 */ }
    } finally {
      if (releaseConnection) {
        try { releaseConnection(); } catch (ignored) { /* 忽略 */ }
        releaseConnection = null;
      }
    }
  }

  try {
    if (!socket || typeof socket.on !== 'function') {
      throw new Error('handle-connection called without a valid socket');
    }

    /* 先绑定 close/error/pong 处理器，再做任何检查，
       保证检查失败 terminate 时计数也能被递减，不留僵尸 socket */
    socket.isAlive = true;
    socket.on('close', cleanup);
    socket.on('error', (error) => { hazel.emit('error', error, socket); });
    // 控制帧限流：ping 与 pong 共用一个令牌桶，超限直接 terminate。
    // pong 正常通过时置 isAlive（心跳回收口径不变）。
    const consumeControlToken = makeTokenBucket(
      CONTROL_BUCKET_CAPACITY, CONTROL_BUCKET_REFILL_PER_SEC);
    socket.on('ping', () => {
      if (!consumeControlToken()) {
        try { socket.terminate(); } catch (ignored) { /* 忽略 */ }
      }
    });
    socket.on('pong', () => {
      if (!consumeControlToken()) {
        try { socket.terminate(); } catch (ignored) { /* 忽略 */ }
        return;
      }
      socket.isAlive = true;
    });

    /* 接管连接计数：优先用 boot.js verifyClient 预留的凭据（已计数），
       没有凭据时（例如绕过 verifyClient 直接进来）自己 acquire 一份，
       超限则拒绝；两种路径都只计数一次、close 时只递减一次。 */
    const reservation = request && request.__etcConnectionReservation;
    if (reservation && typeof reservation.release === 'function') {
      reservation.transferred = true;
      releaseConnection = reservation.release;
      socket.remoteAddress = reservation.address;
    }

    // 获取客户端地址（口径与 verifyClient 一致：默认 TCP 地址，
    // behindReverseProxy 时才取 XFF 最后一跳并校验，非法回退 TCP 地址；
    // ::ffff: 前缀已在 getClientAddress 里去掉）
    let clientAddress = '';
    if (typeof core.getClientAddress === 'function') {
      clientAddress = core.getClientAddress(request, mainConfig.behindReverseProxy);
    } else if (request && request.socket && typeof request.socket.remoteAddress === 'string') {
      clientAddress = request.socket.remoteAddress.replace(/^::ffff:/i, '');
    }
    if (clientAddress) { socket.remoteAddress = clientAddress; }
    if (typeof socket.remoteAddress !== 'string' || socket.remoteAddress === '') {
      socket.remoteAddress = 'unknown';
    }

    if (!releaseConnection) {
      if (typeof core.acquireConnectionSlot !== 'function') {
        socket.terminate();
        return;
      }
      const positiveIntOr = (typeof core.positiveIntOr === 'function')
        ? core.positiveIntOr
        : ((value, fallback) => {
            let number = Number(value);
            return (Number.isFinite(number) && number >= 1) ? Math.floor(number) : fallback;
          });
      const slot = core.acquireConnectionSlot(
        socket.remoteAddress,
        positiveIntOr(mainConfig.maxConnections, 1000),
        positiveIntOr(mainConfig.maxConnectionsPerIP, 20)
      );
      if (!slot.ok) {
        socket.terminate();
        return;
      }
      releaseConnection = slot.release;
    }

    // 检查该地址是否请求频率过高
    if (typeof core.checkAddress === 'function' && core.checkAddress(socket.remoteAddress, 3)) {
      try {
        socket.send(JSON.stringify({ cmd: 'warn', code: 'RATE_LIMITED', text: '您的操作过于频繁，请稍后再试。', time: Date.now() }));
      } catch (ignored) { /* 忽略 */ }
      socket.terminate();
      return;
    }

    // 检查该地址的 CIDR 是否在允许 / 禁止列表中
    // （checkIP 恒返回 [bool, bool]，IPv6 返回 [false, false]，这里再兜底一次）
    let checkResult = (typeof core.checkIP === 'function')
      ? core.checkIP(socket.remoteAddress)
      : [false, false];
    if (!Array.isArray(checkResult)) { checkResult = [false, false]; }
    socket.isAllowedIP = checkResult[0] === true;
    socket.isDeniedIP = checkResult[1] === true;

    // 检查该地址是否在封禁列表中
    const banned = (Array.isArray(hold.bannedIPlist) && hold.bannedIPlist.includes(socket.remoteAddress)) ||
      socket.isDeniedIP;
    if (banned) {
      try {
        socket.send(JSON.stringify({ cmd: 'warn', code: 'BANNED', text: '您已经被全域封禁，如果您对此有任何疑问，请联系管理员。', time: Date.now() }));
      } catch (ignored) { /* 忽略 */ }
      socket.terminate();
      return;
    }

    /* 绑定 message 事件（isBinary 一并传给 handleData 做二进制帧拒绝）。
       监听最前面先过数据帧令牌桶，超限 terminate，不进 handleData。 */
    const consumeDataToken = makeTokenBucket(
      DATA_BUCKET_CAPACITY, DATA_BUCKET_REFILL_PER_SEC);
    socket.on('message', (message, isBinary) => {
      if (!consumeDataToken()) {
        try { socket.terminate(); } catch (ignored) { /* 忽略 */ }
        return;
      }
      Promise.resolve()
        .then(() => core.handleData(socket, message, isBinary))
        .catch((error) => {
          try { hazel.emit('error', error, socket); } catch (ignored) { /* 忽略 */ }
        });
    });

    /* 未 join 截止：到点时 socket.channel 仍未被设置（没 join 成功）就 terminate；
       已 join 的连接不受影响。close 时 cleanup 会清掉这个定时器。
       首页轮询 getchannels 的连接可经 __etcExtendJoinDeadline 延后截止
       （getchannels 成功后调用），避免首页开久了被误杀；没发过
       getchannels 的连接仍按原 60s 截止回收。 */
    socket.__etcJoinDeadline = Date.now() + JOIN_DEADLINE_MS;
    socket.__etcExtendJoinDeadline = function () {
      if (typeof socket.channel !== 'undefined') { return; }
      socket.__etcJoinDeadline = Date.now() + JOIN_DEADLINE_MS;
    };
    const checkJoinDeadline = () => {
      joinTimer = null;
      if (typeof socket.channel !== 'undefined') { return; }
      const remaining = socket.__etcJoinDeadline - Date.now();
      if (remaining > 0) {
        // 截止被延后过：按剩余时间重新排一轮
        joinTimer = setTimeout(checkJoinDeadline, remaining);
        if (typeof joinTimer.unref === 'function') { joinTimer.unref(); }
        return;
      }
      try { socket.terminate(); } catch (ignored) { /* 忽略 */ }
    };
    joinTimer = setTimeout(checkJoinDeadline, JOIN_DEADLINE_MS);
    if (typeof joinTimer.unref === 'function') { joinTimer.unref(); }

    // 计入全局频率
    if (typeof core.increaseGlobalRate === 'function') {
      core.increaseGlobalRate();
    }

    // 极端情况下 socket 在绑定 close 处理器前就已经关闭：
    // close 事件不会再来，手动跑一次清理避免计数泄漏。
    if (socket.readyState === 3 /* CLOSED */) {
      cleanup();
    }
  } catch (error) {
    // 整体兜底：任何检查/绑定失败都 terminate，不留僵尸 socket；
    // close 事件（或下面的手动 cleanup）负责递减计数。
    try { hazel.emit('error', error, socket); } catch (ignored) { /* 忽略 */ }
    try {
      if (socket && typeof socket.terminate === 'function') { socket.terminate(); }
    } catch (ignored) { /* 忽略 */ }
    if (!socket || socket.readyState === 3 /* CLOSED */) {
      cleanup();
    }
  }
}

export const name = 'handle-connection';
export const moduleType = 'system';
