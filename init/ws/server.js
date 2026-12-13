// 负责查找 socket、对 socket 发送消息、广播消息等操作

// 单个 socket 的发送缓冲上限。慢消费者（不读数据）会让 bufferedAmount
// 无界增长直至内存耗尽；超过上限直接 terminate 该 socket（而不是跳过），
// 因为跳过只会让它继续占着连接和后续广播的遍历成本，且消息已经不可靠。
const DEFAULT_MAX_BUFFERED_AMOUNT = 256 * 1024; // 256KiB

export async function run(hazel, core, hold) {
  // 可由 mainConfig.maxBufferedAmount 覆盖（非法值回退默认）
  const mainConfig = hazel.mainConfig || {};
  const maxBufferedAmount = (typeof core.positiveIntOr === 'function')
    ? core.positiveIntOr(mainConfig.maxBufferedAmount, DEFAULT_MAX_BUFFERED_AMOUNT)
    : DEFAULT_MAX_BUFFERED_AMOUNT;
  function sendRaw(socket, text) {
    if (!socket || socket.readyState !== 1 /* OPEN */) { return false; }
    if (typeof socket.bufferedAmount === 'number' && socket.bufferedAmount > maxBufferedAmount) {
      try { socket.terminate(); } catch (ignored) { /* 忽略 */ }
      return false;
    }
    socket.send(text);
    return true;
  }

  function clientList(sockets) {
    if (sockets && typeof sockets.forEach === 'function') { return sockets; }
    if (hold.wsServer && hold.wsServer.clients) { return hold.wsServer.clients; }
    return [];
  }

  // 所有下行消息统一带毫秒时间戳 time：前端 pushMessage 用
  // new Date(args.time) 显示消息时间（缺省才回退本地时间），
  // 秒级时间戳会显示成 1970 年。只补缺失的 time，不覆盖调用方已给的值；
  // 这是纯加字段，旧客户端忽略即可。
  function stampTime(payload) {
    if (payload && typeof payload === 'object' && typeof payload.time !== 'number') {
      payload.time = Date.now();
    }
    return payload;
  }

  // 向指定的 socket 发送消息
  core.reply = function (payload, socket) {
    try {
      return sendRaw(socket, JSON.stringify(stampTime(payload)));
    } catch (error) {
      hazel.emit('error', error, socket);
      return false;
    }
  }

  // 使用属性为字符串的过滤条件查找 socket
  core.findSocket = function (filter, sockets) {
    if (!filter || typeof filter !== 'object') { return []; }
    let attrs = Object.keys(filter);
    let matches = [];
    clientList(sockets).forEach((socket) => {
      if (!socket) { return; }
      for (let attr of attrs) {
        if (socket[attr] !== filter[attr]) { return; }
      }
      matches.push(socket);
    });
    return matches;
  }

  // 使用一个属性作为过滤条件查找 socket
  core.findSocketTiny = function (attr, value) {
    let matches = [];
    clientList().forEach((socket) => {
      if (socket && socket[attr] === value) {
        matches.push(socket);
      }
    });
    return matches;
  }

  // 根据给定的用户等级查找 socket
  core.findSocketByLevel = function (level, sockets) {
    let matches = [];
    clientList(sockets).forEach((socket) => {
      if (socket && typeof socket.level === 'number' && socket.level >= level) {
        matches.push(socket);
      }
    });
    return matches;
  }

  // 向指定的一些 socket 广播消息（只 stringify 一次，复用同一字符串）
  core.broadcast = function (payload, sockets) {
    let text;
    try {
      text = JSON.stringify(stampTime(payload));
    } catch (error) {
      hazel.emit('error', error);
      return;
    }
    if (!sockets || typeof sockets.forEach !== 'function') { return; }
    sockets.forEach((socket) => {
      try {
        sendRaw(socket, text);
      } catch (error) {
        hazel.emit('error', error, socket);
      }
    });
  }
}

export const priority = 32;
