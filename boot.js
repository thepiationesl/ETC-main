import { WebSocketServer } from 'ws';
import { BlockList } from 'node:net'; // 包 C：CIDR 列表形状判断（hold 初始化）
// import { createServer } from 'http';

// 监听失败类错误码：这类错误说明服务根本没起来，直接退出而不是带病运行
const LISTEN_ERROR_CODES = new Set(['EADDRINUSE', 'EACCES', 'EADDRNOTAVAIL', 'EINVAL']);

export default async function (hazel, core, hold) {
  // 冻结对象和函数的原型链
  Object.freeze(Object.prototype);
  Object.freeze(Function.prototype);

  const mainConfig = hazel.mainConfig || {};
  // host 由包1 的契约提供（默认 127.0.0.1）；这里再兜底一次，
  // 缺失/非法时只监听回环，绝不默认暴露到 0.0.0.0。
  const host = (typeof mainConfig.host === 'string' && mainConfig.host.trim() !== '')
    ? mainConfig.host.trim()
    : '127.0.0.1';
  const port = Number(mainConfig.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('Invalid port in mainConfig: ' + String(mainConfig.port));
  }
  // 限额走 mainConfig 可选字段，缺失/非法时用默认值
  const positiveIntOr = (typeof core.positiveIntOr === 'function')
    ? core.positiveIntOr
    : ((value, fallback) => {
        let number = Number(value);
        return (Number.isFinite(number) && number >= 1) ? Math.floor(number) : fallback;
      });
  // ws 的 maxPayload 默认是 100MiB，单个帧就能打爆内存，必须显式收紧
  const maxPayload = positiveIntOr(mainConfig.maxPayload, 65536);
  const maxConnections = positiveIntOr(mainConfig.maxConnections, 1000);
  const maxConnectionsPerIP = positiveIntOr(mainConfig.maxConnectionsPerIP, 20);

  // ---- 先初始化 hold 状态，再建服务器，避免连接进来时状态还没就绪 ----
  // 频率限制器用（Map 存储，避免 __proto__ 之类键污染普通对象）
  hold.rateRecords = new Map();
  if (!Number.isFinite(hold.perviousRate)) { hold.perviousRate = 1000; }

  // 保存一些服务器的运行数据（无原型对象，键名不会撞到原型链）
  if (!hold.stats || typeof hold.stats !== 'object') { hold.stats = Object.create(null); }

  // 连接并发计数（与 handle-connection 共用，口径见 init/utility.js）
  if (!(hold.connectionCounts instanceof Map)) { hold.connectionCounts = new Map(); }
  if (!Number.isFinite(hold.connectionCountTotal) || hold.connectionCountTotal < 0) {
    hold.connectionCountTotal = 0;
  }

  // CIDR 列表（allow 列表每次启动从文件重读；deny 列表保留既有内容）。
  // 形状为 node:net BlockList（支持 IPv4/IPv6）；instanceof 判断保证
  // 热重载时不把既有 deny 列表清空（旧数组形状由 address-checker 迁移）。
  if (!(hold.allowCIDRlist instanceof BlockList)) { hold.allowCIDRlist = new BlockList(); }
  if (!(hold.denyCIDRlist instanceof BlockList)) { hold.denyCIDRlist = new BlockList(); }
  // allow.txt 缺失/不可读时 loadAllowCIDR 会抛明确错误，在监听前就失败退出
  core.loadAllowCIDR();

  // 添加本机回环地址到允许列表（IPv4 与 IPv6 各一份）
  core.allowCIDR('127.0.0.1/24');
  core.allowCIDR('::1/128');

  // 封禁的 IP 列表
  if (!Array.isArray(hold.bannedIPlist)) { hold.bannedIPlist = []; }
  // 封禁的识别码（trip）集合：有 trip 的用户按 trip 封禁，匿名才封 IP
  if (!(hold.bannedTrips instanceof Set)) { hold.bannedTrips = new Set(); }

  // CIDR 检查规则
  if (typeof hold.checkCIDRglobal !== 'boolean') { hold.checkCIDRglobal = false; }
  if (!(hold.checkCIDRchannelList instanceof Map)) { hold.checkCIDRchannelList = new Map(); }

  // 聊天室列表
  if (!(hold.channel instanceof Map)) { hold.channel = new Map(); }
  if (typeof hold.lockAllChannels !== 'boolean') { hold.lockAllChannels = false; }

  // 禁言时间列表（IP -> 解禁时间戳）
  if (!(hold.muteUntil instanceof Map)) { hold.muteUntil = new Map(); }
  // 按识别码（trip）禁言的时间列表（trip -> 解禁时间戳）
  if (!(hold.mutedTrips instanceof Map)) { hold.mutedTrips = new Map(); }

  // 保存服务器启动时间，上次重读时间
  hold.startTime = Date.now();
  hold.lastReloadTime = Date.now();

  // 日志目录由 init/core/logger.js 负责创建（mkdir recursive），boot 不重复做。

  // ---- 创建 WebSocket 服务器 ----
  // verifyClient 做全局 + per-IP 并发上限：接受才计数，拒绝不计数。
  // per-IP 的地址口径与 handle-connection 完全一致（core.getClientAddress）：
  // 默认用 TCP 对端地址，behindReverseProxy 时才看 XFF 最后一跳并校验。
  function verifyClient(info, callback) {
    try {
      const request = info && info.req;
      let address = '';
      if (typeof core.getClientAddress === 'function') {
        address = core.getClientAddress(request, mainConfig.behindReverseProxy);
      } else if (request && request.socket && typeof request.socket.remoteAddress === 'string') {
        // utility 没加载成功时的兜底：只信 TCP 地址，不看 XFF
        address = request.socket.remoteAddress.replace(/^::ffff:/i, '');
      }

      if (typeof core.acquireConnectionSlot !== 'function') {
        // 计数器不可用时 fail-closed，拒绝新连接而不是无上限放行
        callback(false, 503, 'Service Unavailable');
        return;
      }

      const slot = core.acquireConnectionSlot(address, maxConnections, maxConnectionsPerIP);
      if (!slot.ok) {
        callback(false, slot.reason === 'per-ip' ? 429 : 503,
          slot.reason === 'per-ip' ? 'Too Many Connections' : 'Service Unavailable');
        return;
      }

      // 把计数凭据挂到 request 上，handle-connection 接管后在 close 时 release。
      // 若握手在 connection 事件前就断开，req.socket 的 close 兜底 release，
      // 保证不漏减；transferred 标记保证不与 handle-connection 双减。
      const reservation = { address: slot.address, release: slot.release, transferred: false };
      if (request) { request.__etcConnectionReservation = reservation; }
      if (request && request.socket && typeof request.socket.once === 'function') {
        request.socket.once('close', () => {
          if (!reservation.transferred) { reservation.release(); }
        });
      }

      callback(true);
    } catch (error) {
      try { callback(false, 500, 'Internal Server Error'); } catch (ignored) { /* 忽略 */ }
    }
  }

  hold.wsServer = new WebSocketServer({ host, port, maxPayload, verifyClient });

  let listening = false;
  hold.wsServer.on('listening', () => {
    listening = true;
    let actualPort = port;
    try {
      const address = hold.wsServer.address();
      if (address && typeof address.port === 'number') { actualPort = address.port; }
    } catch (ignored) { /* 忽略，用配置端口 */ }
    console.log('WebSocket server listening on ' + host + ':' + actualPort);
    try {
      core.log(core.LOG_LEVEL.LOG, 'WebSocket server listening on ' + host + ':' + actualPort);
    } catch (ignored) { /* 日志失败不影响服务就绪 */ }
  });

  hold.wsServer.on('error', (error) => {
    const code = error && error.code;
    if (!listening || LISTEN_ERROR_CODES.has(code)) {
      // 监听失败（端口占用/无权限/地址不可用等）：打印并退出，
      // 不要留下一个没在监听却假装在跑的进程。
      console.error('WebSocket server failed to listen on ' + host + ':' + port +
        (code ? ' (' + code + ')' : '') + ': ' +
        ((error && error.message) || String(error)));
      process.exit(1);
      return;
    }
    hazel.emit('error', error);
  });

  hold.wsServer.on('connection', (socket, request) => {
    // runFunction 内部会吞异常并返回 false；这里兜底 terminate，
    // 避免处理函数缺失/失败时留下一个没人管的僵尸 socket。
    Promise.resolve(hazel.runFunction('handle-connection', socket, request))
      .then((result) => {
        if (result === false) {
          try { socket.terminate(); } catch (ignored) { /* 忽略 */ }
        }
      })
      .catch(() => {
        try { socket.terminate(); } catch (ignored) { /* 忽略 */ }
      });
  });

  // 启动 WebSocket Heartbeat；interval 引用存到 hold 上供优雅退出时 clearInterval
  if (hold.heartbeatInterval) { clearInterval(hold.heartbeatInterval); }
  const heartbeatIntervalMs = positiveIntOr(mainConfig.wsHeartbeatInterval, 16000);
  hold.heartbeatInterval = setInterval(() => {
    Promise.resolve(hazel.runFunction('heartbeat')).catch(() => { /* heartbeat 内部已逐个兜底 */ });
  }, heartbeatIntervalMs);
  if (typeof hold.heartbeatInterval.unref === 'function') { hold.heartbeatInterval.unref(); }

  core.log(core.LOG_LEVEL.LOG, 'Server initialized');
};
