import { WebSocketServer } from 'ws';
import { createServer } from 'node:http';
import { BlockList } from 'node:net';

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

  // ---- Origin 白名单（防跨站 WebSocket 劫持 / CSWSH）----
  // config.json 的 allowedOrigins 数组；环境变量 ETC_ALLOWED_ORIGINS
  // （逗号分隔）设置时整体覆盖。条目为完整 origin（如 https://chat.example.com），
  // 特殊条目 '*' 表示放行任意 Origin（不推荐，仅本地调试）。
  function parseAllowedOrigins() {
    let entries = null;
    const envValue = process.env.ETC_ALLOWED_ORIGINS;
    if (typeof envValue === 'string' && envValue.trim() !== '') {
      entries = envValue.split(',');
    } else if (Array.isArray(mainConfig.allowedOrigins)) {
      entries = mainConfig.allowedOrigins;
    }
    const origins = new Set();
    for (const entry of entries || []) {
      if (typeof entry !== 'string') { continue; }
      const trimmed = entry.trim();
      if (trimmed === '') { continue; }
      if (trimmed === '*') { origins.add('*'); continue; }
      try {
        // 规范化为 origin（协议+主机+端口），与请求 Origin 的 u.origin 精确比对
        origins.add(new URL(trimmed).origin);
      } catch (ignored) {
        // 写错的条目直接忽略，不让它变成意外放行
      }
    }
    return origins;
  }
  const allowedOrigins = parseAllowedOrigins();

  function isLoopbackHostname(hostname) {
    if (typeof hostname !== 'string') { return false; }
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  }

  // 对外 Host：反代后面取 X-Forwarded-Host 首跳（代理写入的对外域名），
  // 否则取 Host 头。仅 behindReverseProxy 时才信转发头，与 XFF 口径一致。
  function externalHostOf(request) {
    const headers = (request && request.headers) || {};
    let host = '';
    if (mainConfig.behindReverseProxy) {
      let forwarded = headers['x-forwarded-host'];
      if (Array.isArray(forwarded)) { forwarded = forwarded.join(','); }
      if (typeof forwarded === 'string' && forwarded.trim() !== '') {
        host = forwarded.split(',')[0].trim();
      }
    }
    if (host === '' && typeof headers.host === 'string') {
      host = headers.host.trim();
    }
    if (host === '') { return null; }
    try {
      const parsed = new URL('http://' + host);
      return { host: parsed.host.toLowerCase(), hostname: parsed.hostname.toLowerCase() };
    } catch (ignored) {
      return null;
    }
  }

  // Origin 校验口径：
  //  - 白名单含 '*'：全放行；无 Origin 头（非浏览器客户端）：放行；
  //  - Origin: null（沙箱 iframe / file:// 等）：仅 Host 为回环时放行；
  //  - 白名单精确匹配 u.origin：放行；同源（u.host === 对外 Host）：放行；
  //  - 双回环（Origin 与 Host 都是回环，本地开发跨端口）：放行；其余拒绝。
  function isOriginAllowed(request) {
    if (allowedOrigins.has('*')) { return true; }
    const headers = (request && request.headers) || {};
    const origin = headers.origin;
    if (typeof origin !== 'string' || origin.trim() === '') { return true; }
    const external = externalHostOf(request);
    if (origin.trim() === 'null') {
      return !!(external && isLoopbackHostname(external.hostname));
    }
    let parsedOrigin;
    try {
      parsedOrigin = new URL(origin.trim());
    } catch (ignored) {
      return false;
    }
    if (allowedOrigins.has(parsedOrigin.origin)) { return true; }
    if (!external) { return false; }
    if (parsedOrigin.host.toLowerCase() === external.host) { return true; }
    if (isLoopbackHostname(parsedOrigin.hostname) &&
        isLoopbackHostname(external.hostname)) { return true; }
    return false;
  }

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

      // Origin 校验在占用连接名额之前：跨站请求直接 403，不消耗并发计数
      if (!isOriginAllowed(request)) {
        callback(false, 403, 'Forbidden');
        return;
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

  // 自建 HTTP server 再交给 ws：普通 HTTP 请求回 426（本服务只有 WS），
  // 并给握手阶段加超时，防慢连接（slowloris）长期占着 socket 不发完请求头。
  const httpServer = createServer((request, response) => {
    response.writeHead(426, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Connection': 'close',
    });
    response.end('Upgrade Required: this server only accepts WebSocket connections.\n');
  });
  httpServer.headersTimeout = 10000;
  httpServer.requestTimeout = 15000;
  hold.httpServer = httpServer;

  hold.wsServer = new WebSocketServer({
    server: httpServer,
    maxPayload,
    verifyClient,
    // 控制帧：自动回 pong，但待发 pong 队列封顶，防 ping 洪泛堆积内存；
    // per-socket ping/pong 频率另在 handle-connection 令牌桶限流。
    autoPong: true,
    maxPendingAutoPongs: 16,
    // 关闭压缩：防压缩炸弹/CRIME 类问题，也省 CPU（聊天文本收益有限）
    perMessageDeflate: false,
    clientTracking: true,
  });

  let listening = false;
  httpServer.on('listening', () => {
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

  httpServer.on('error', (error) => {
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

  httpServer.listen(port, host);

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
