// 各种不知道在哪能用到的工具函数
import { isIP } from 'node:net';

export async function run(hazel, core, hold) {
  // 净化对象以防止原型链污染（只复制自有属性）
  core.purifyObject = function (input) {
    let output = Object.create(null);
    if (!input || typeof input !== 'object') { return output; }
    for (let objectKey of Object.keys(input)) {
      if (objectKey !== '__proto__' && objectKey !== 'constructor' && objectKey !== 'prototype') {
        output[objectKey] = input[objectKey];
      }
    }
    return output;
  }

  // 从数组中删除指定元素
  core.removeFromArray = function (array, element) {
    if (!Array.isArray(array)) { return false; }
    let index = array.indexOf(element);
    if (index > -1) {
      array.splice(index, 1);
      return true;
    } else {
      return false;
    }
  }

  // 拆分字符串中的参数
  core.splitArgs = function (line) {
    if (typeof line !== 'string') { return []; }
    let args = [];
    line.split(' ').forEach((arg) => {
      if (arg !== '') args.push(arg);
    });
    return args;
  }

  // 获取就像 [20:42:13] 一样的时间字符串
  core.getTimeString = function () {
    let timeNow = new Date();
    let hour = timeNow.getHours();
    let min = timeNow.getMinutes();
    let sec = timeNow.getSeconds();
    if (hour < 10) { hour = '0' + hour; }
    if (min < 10) { min = '0' + min; }
    if (sec < 10) { sec = '0' + sec; }
    return '[' + hour + ':' + min + ':' + sec + ']';
  }

  // 获取就像 21-06-18 一样的日期字符串（保持既有日志文件名格式，不补零）
  core.getDateString = function () {
    let timeNow = new Date();
    return (timeNow.getFullYear() - 2000) + '-' + (timeNow.getMonth() + 1) + '-' + timeNow.getDate();
  }

  // 配置里的正整数选项：非法值（非数字 / NaN / <=0）一律回退到默认值，
  // 避免把 0 或 NaN 当成“无限制”或让上限比较恒假。
  core.positiveIntOr = function (value, fallback) {
    let number = Number(value);
    if (!Number.isFinite(number) || number < 1) { return fallback; }
    return Math.floor(number);
  }

  // 规范化地址：去空白、去 IPv4-mapped IPv6 前缀 ::ffff:
  core.normalizeAddress = function (address) {
    if (typeof address !== 'string') { return ''; }
    let normalized = address.trim();
    if (normalized.toLowerCase().startsWith('::ffff:')) {
      normalized = normalized.slice(7);
    }
    return normalized;
  }

  // 取客户端地址。默认只信 TCP 对端地址；
  // 仅当 behindReverseProxy 为真时才看 X-Forwarded-For，
  // 且只取最后一跳（离本机最近的代理写入的那一跳，前面的都可由客户端伪造），
  // 并用 net.isIP 校验，非法则回退到 TCP 地址，绝不整串信任。
  core.getClientAddress = function (request, behindReverseProxy) {
    let tcpAddress = '';
    try {
      tcpAddress = core.normalizeAddress(
        (request && request.socket && request.socket.remoteAddress) ||
        (request && request.connection && request.connection.remoteAddress) ||
        ''
      );
    } catch (error) {
      tcpAddress = '';
    }

    if (!behindReverseProxy || !request || !request.headers) {
      return tcpAddress;
    }

    let forwardedFor = request.headers['x-forwarded-for'];
    if (Array.isArray(forwardedFor)) { forwardedFor = forwardedFor.join(','); }
    if (typeof forwardedFor !== 'string' || forwardedFor.trim() === '') {
      return tcpAddress;
    }

    let lastHop = core.normalizeAddress(forwardedFor.split(',').pop());
    if (isIP(lastHop)) { return lastHop; }
    return tcpAddress;
  }

  // 限流/计数分键：IPv4 原样；IPv4-mapped IPv6 还原为 IPv4；
  // IPv6 取前 64 位（/64 聚合）——同一 /64 内换地址不能绕过 per-IP
  // 上限与频率限制。非 IP 字符串（'unknown' 等）原样返回。
  // 注意：这只用于分键，socket.remoteAddress 与 archive 仍用精确地址。
  core.limitKey = function (address) {
    if (typeof address !== 'string' || address === '') { return 'unknown'; }
    let normalized = core.normalizeAddress(address);
    // 去掉 zone id（如 fe80::1%eth0）
    const zoneIndex = normalized.indexOf('%');
    if (zoneIndex >= 0) { normalized = normalized.slice(0, zoneIndex); }
    const version = isIP(normalized);
    if (version === 4) { return normalized; }
    if (version !== 6) { return normalized; }
    // 展开 IPv6 为 8 组 16 位数
    let rest = normalized.toLowerCase();
    // 末尾内嵌 IPv4（如 64:ff9b::192.0.2.1）先换算成两组十六进制
    const v4Match = rest.match(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (v4Match) {
      const hi = ((Number(v4Match[1]) << 8) | Number(v4Match[2])).toString(16);
      const lo = ((Number(v4Match[3]) << 8) | Number(v4Match[4])).toString(16);
      rest = rest.slice(0, rest.length - v4Match[0].length) + hi + ':' + lo;
    }
    let groups;
    const doubleColon = rest.indexOf('::');
    if (doubleColon >= 0) {
      const left = rest.slice(0, doubleColon).split(':').filter((g) => g !== '');
      const right = rest.slice(doubleColon + 2).split(':').filter((g) => g !== '');
      const missing = 8 - left.length - right.length;
      groups = left.concat(Array(Math.max(0, missing)).fill('0'), right);
    } else {
      groups = rest.split(':');
    }
    if (groups.length !== 8) { return normalized; }
    const head = groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16));
    return head.join(':') + '::/64';
  }

  // 连接并发计数：boot.js 的 verifyClient 与 handle-connection 共用同一份
  // hold.connectionCounts（Map: ip -> 并发数）与 hold.connectionCountTotal。
  // 口径：verifyClient 接受时 acquire 并计数，拒绝时不计数；
  // handle-connection 接管后在 socket close 时 release（release 幂等，
  // 只递减一次）；若握手在 connection 事件前就断了，boot.js 里挂在
  // req.socket close 上的兜底也会 release，不会漏减/双减。
  core.acquireConnectionSlot = function (address, maxConnections, maxConnectionsPerIP) {
    if (!(hold.connectionCounts instanceof Map)) {
      hold.connectionCounts = new Map();
    }
    if (!Number.isFinite(hold.connectionCountTotal) || hold.connectionCountTotal < 0) {
      // 总数与 Map 不一致时以 Map 为准重算
      let total = 0;
      hold.connectionCounts.forEach((count) => { total += count; });
      hold.connectionCountTotal = total;
    }

    // 精确地址保留在返回值里（socket.remoteAddress/archive 用），
    // 计数分键走 limitKey（IPv6 按 /64 聚合）
    let exactAddress = (typeof address === 'string' && address !== '') ? address : 'unknown';
    let key = core.limitKey(exactAddress);
    let limitTotal = core.positiveIntOr(maxConnections, 1000);
    let limitPerIP = core.positiveIntOr(maxConnectionsPerIP, 20);

    if (hold.connectionCountTotal >= limitTotal) {
      return { ok: false, reason: 'global' };
    }
    if ((hold.connectionCounts.get(key) || 0) >= limitPerIP) {
      return { ok: false, reason: 'per-ip' };
    }

    hold.connectionCounts.set(key, (hold.connectionCounts.get(key) || 0) + 1);
    hold.connectionCountTotal += 1;

    let released = false;
    return {
      ok: true,
      address: exactAddress,
      release: function () {
        if (released) { return; }
        released = true;
        let remaining = (hold.connectionCounts.get(key) || 0) - 1;
        if (remaining > 0) {
          hold.connectionCounts.set(key, remaining);
        } else {
          hold.connectionCounts.delete(key);
        }
        hold.connectionCountTotal = Math.max(0, hold.connectionCountTotal - 1);
      }
    };
  }
}

export const priority = 0
