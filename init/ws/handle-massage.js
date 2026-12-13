// 处理客户端发来的消息（文件名 handle-massage 是历史拼写，保持不变）

const RATE_LIMIT_REPLY_INTERVAL_MS = 5000;

// 文本类命令的单条 text 字符上限（分发前校验，超限回 TOO_LARGE 不断开）。
// emote 的 cmd 名是 'me'；/w、/r 经 chat 行进入，已被 chat 上限覆盖。
const TEXT_LIMITS = { chat: 16000, whisper: 16000, me: 16000, broadcast: 16000 };
// JSON 对象键数/键长上限：合法命令最多几个键，超限按畸形 terminate
const MAX_JSON_KEYS = 16;
const MAX_JSON_KEY_LENGTH = 32;

export async function run(hazel, core, hold) {
  function terminateQuietly(socket) {
    try { socket.terminate(); } catch (ignored) { /* 忽略 */ }
  }

  // 日志预览：截断到 100 字符并去掉换行/控制字符，
  // 畸形输入不原文全文入日志（防日志注入与日志膨胀）
  function preview(text) {
    // 先脱敏 password/passcode/key 字段值再截断，避免畸形 JSON 把
    // 凭证明文写进日志（脱敏在截断前做，防值跨过截断点泄漏前半截）
    return String(text)
      .replace(/("(?:password|passcode|key)"\s*:\s*")[^"]*(")/gi, '$1***$2')
      .slice(0, 100)
      .replace(/[\u0000-\u001f\u007f]/g, ' ');
  }

  function logWarn(parts) {
    try {
      core.log(core.LOG_LEVEL.WARN, parts);
    } catch (ignored) { /* 日志失败不影响消息处理 */ }
  }

  core.handleData = async function (socket, data, isBinary) {
    // 整个处理包在 try/catch 里，任何异常都不产生 unhandled rejection
    try {
      if (!socket || typeof socket.terminate !== 'function') { return; }

      // 检查该地址是否请求频率过高。限流命中不逐条回复：
      // 同一 socket 最多每 5 秒回一次 RATE_LIMITED，其余静默丢弃，
      // 避免回复本身被当成放大器。
      if (typeof core.checkAddress === 'function' && core.checkAddress(socket.remoteAddress, 1)) {
        const now = Date.now();
        const lastReplyAt = socket.__etcLastRateLimitReplyAt || 0;
        if (now - lastReplyAt >= RATE_LIMIT_REPLY_INTERVAL_MS) {
          socket.__etcLastRateLimitReplyAt = now;
          if (typeof core.replyWarn === 'function') {
            core.replyWarn('RATE_LIMITED', '您的操作过于频繁，请稍后再试。', socket);
          } else {
            try {
              socket.send(JSON.stringify({ cmd: 'warn', code: 'RATE_LIMITED', text: '您的操作过于频繁，请稍后再试。', time: Date.now() }));
            } catch (ignored) { /* 忽略 */ }
          }
        }
        return;
      }

      // 二进制帧直接拒绝：记日志后 terminate（协议只接受文本 JSON）
      if (isBinary === true) {
        const byteLength = (data && typeof data.byteLength === 'number') ? data.byteLength
          : (data && typeof data.length === 'number') ? data.length : 0;
        logWarn(['Binary frame received from', socket.remoteAddress, 'bytes:', byteLength]);
        terminateQuietly(socket);
        return;
      }

      // 先查字节长度再 toString，避免对超长输入做无谓的字符串转换。
      // dataMaximumLength 是字符数上限；UTF-8 每字符最多 3 字节（BMP），
      // 字节数超过 3 倍上限必然超长，先在这里回 TOO_LARGE。
      const maxLength = (core.config && Number.isFinite(core.config.dataMaximumLength) &&
        core.config.dataMaximumLength >= 1)
        ? Math.floor(core.config.dataMaximumLength)
        : 32768;

      let byteLength;
      if (typeof data === 'string') {
        byteLength = Buffer.byteLength(data, 'utf8');
      } else if (Buffer.isBuffer(data) || data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
        byteLength = data.byteLength;
      } else {
        // 其它类型（ws 正常不会给出）按畸形输入处理
        logWarn(['Unexpected message type received from', socket.remoteAddress, typeof data]);
        terminateQuietly(socket);
        return;
      }

      if (byteLength < 1) { return; } // 空帧静默忽略（保持既有行为）
      if (byteLength > maxLength * 3) {
        core.replyWarn('TOO_LARGE', '您发送的消息过长，请缩短后再试。', socket);
        return;
      }

      const text = (typeof data === 'string') ? data : Buffer.from(
        ArrayBuffer.isView(data) ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data
      ).toString('utf8');

      // 字符数超长：明确回 warn/TOO_LARGE，不再静默丢弃
      if (text.length > maxLength) {
        core.replyWarn('TOO_LARGE', '您发送的消息过长，请缩短后再试。', socket);
        return;
      }

      // 将消息转换为 JSON 对象
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        // 只记长度 + 截断预览，不记原文全文
        logWarn(['Malformed JSON data received from', socket.remoteAddress,
          'length:', text.length, 'preview:', preview(text)]);
        // 按照惯例，如果消息不是 JSON 格式，则关闭连接
        terminateQuietly(socket);
        return;
      }

      // JSON 必须是 非 null、非数组的对象（null/数组/标量都拒绝）
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        core.replyMalformedCommand(socket);
        terminateQuietly(socket);
        return;
      }
      data = parsed;

      // JSON 对象中每个属性都必须是字符串
      // 且属性名不应该是 __proto__ prototype constructor，否则关闭连接
      const dataKeys = Object.keys(data);
      if (dataKeys.length > MAX_JSON_KEYS) {
        logWarn(['Malformed JSON data received from', socket.remoteAddress,
          'too many keys:', dataKeys.length, 'length:', text.length]);
        terminateQuietly(socket);
        return;
      }
      for (const key of dataKeys) {
        if (key.length > MAX_JSON_KEY_LENGTH) {
          logWarn(['Malformed JSON data received from', socket.remoteAddress,
            'key too long:', key.length, 'length:', text.length]);
          terminateQuietly(socket);
          return;
        }
        if (key === '__proto__' || key === 'prototype' || key === 'constructor') {
          logWarn(['Malformed JSON data received from', socket.remoteAddress,
            'dangerous key:', key, 'length:', text.length]);
          terminateQuietly(socket);
          return;
        }
        if (typeof data[key] !== 'string') {
          logWarn(['Malformed JSON data received from', socket.remoteAddress,
            'non-string value for key:', preview(key), 'length:', text.length]);
          terminateQuietly(socket);
          return;
        }
      }

      if (!data.cmd) { return; } // 消息必须有 cmd 属性（保持既有静默行为）

      // 直接从 hazel 中拿命令
      let command = (hazel.loadedFunctions && typeof hazel.loadedFunctions.get === 'function')
        ? hazel.loadedFunctions.get(data.cmd)
        : undefined;

      // 如果命令不存在，或者不公开，提示命令不存在
      if (!command || typeof command.run !== 'function') {
        core.replyMalformedCommand(socket);
        return;
      }

      // 只允许 ws-command 被客户端触发；system 命令（如 handle-connection、
      // heartbeat）一律拒绝。注意以前写的是 `!command.moduleType === 'ws-command'`，
      // 运算符优先级让它恒为 false，等于没检查。
      if (command.moduleType !== 'ws-command') {
        core.replyMalformedCommand(socket);
        return;
      }

      // requiredLevel 缺失/非法时 fail-closed 拒绝，不默认放行
      if (!Number.isFinite(command.requiredLevel)) {
        core.replyMalformedCommand(socket);
        return;
      }
      const socketLevel = Number.isFinite(socket.level) ? socket.level : 0;
      if (command.requiredLevel > socketLevel) {
        core.replyMalformedCommand(socket);
        return;
      }

      // requiredData 缺失/不是字符串数组时 fail-closed 拒绝
      if (!Array.isArray(command.requiredData) ||
          command.requiredData.some((attr) => typeof attr !== 'string')) {
        core.replyMalformedCommand(socket);
        return;
      }
      for (let attr of command.requiredData) {
        if (typeof data[attr] === 'undefined') {
          core.replyMalformedCommand(socket);
          return;
        }
      }

      // 文本上限：chat/whisper/me/broadcast 的 text 超长回 TOO_LARGE，
      // 不断开连接（与整体 dataMaximumLength 超限口径一致）
      const textLimit = TEXT_LIMITS[data.cmd];
      if (typeof textLimit === 'number' && typeof data.text === 'string' &&
          data.text.length > textLimit) {
        core.replyWarn('TOO_LARGE', '您发送的消息过长，请缩短后再试。', socket);
        return;
      }

      // 运行命令
      try {
        await command.run(hazel, core, hold, socket, data);
      } catch (error) {
        hazel.emit('error', error, socket);
      }

      // 计入全局频率
      if (typeof core.increaseGlobalRate === 'function') {
        core.increaseGlobalRate();
      }
    } catch (error) {
      try {
        hazel.emit('error', error, socket);
      } catch (ignored) {
        console.error(error);
      }
    }
  }
}

export const priority = 32;
