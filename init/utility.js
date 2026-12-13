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

    let key = (typeof address === 'string' && address !== '') ? address : 'unknown';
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
      address: key,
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
