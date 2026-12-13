// 日志记录器
//
// 职责划分：日志目录由本模块负责创建（boot.js 不重复做）。
// - 目录 mkdir recursive mode 0o700，文件 mode 0o600
// - 写失败只降级到 console 并熔断一段时间，绝不 emit('error')
//   （以前 emit error 会被 handle-error 接住再写日志，写失败就递归）
// - 熔断降级时技术日志打原文（节流），archive 只打抑制计数不打原文
//   （聊天存档含用户内容，不应因磁盘故障刷到控制台/容器日志里）
// - 日志行去掉换行/控制字符（含 C1 与双向控制字符），
//   防换行伪造、终端转义注入与双向文本欺骗
// - core.log 的对象参数按键名脱敏（passcode/salt/password/key）
// - fd 缓存：每类日志（log/archive）各缓存一个打开的 fd 追加写，
//   字节计数替代每行 stat；跨天（文件名变化）或轮转时关旧开新。
//   槽位存 hold.__loggerSlots，热重载复用同一批 fd 不泄漏。
// - 单文件超过 10MB 时轮转：rename 为 <文件>.1 再继续写，失败不崩
// - archive 保持既有格式（时间+类型+频道+[trip]nick: 文本，换行转义为 \n）
// 仍是同步写（保持顺序与落盘语义）；体积已由轮转和上层限流约束。

import { chmodSync, closeSync, fstatSync, mkdirSync, openSync, renameSync, writeSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

const MAX_LOG_FILE_BYTES = 10 * 1024 * 1024;
const BREAKER_OPEN_MS = 60000; // 写失败后熔断 60 秒，期间不重试文件写
const CONSOLE_FALLBACK_INTERVAL_MS = 5000; // 熔断期 console 降级输出节流
const SENSITIVE_KEY = /(passcode|password|salt|key)/i;

export async function run(hazel, core, hold) {
  // 日志级别
  core.LOG_LEVEL = {
    DEBUG: 0,
    LOG: 1,
    WARN: 2,
    ERROR: 3
  };
  const LEVEL_PREFIX = ['[DEBUG] ', '[LOG] ', '[WARN] ', '[ERROR] '];

  const mainConfig = hazel.mainConfig || {};
  // logDir 相对路径按 baseDir 解析（不依赖启动时的工作目录）
  const configuredLogDir = (typeof mainConfig.logDir === 'string' && mainConfig.logDir.trim() !== '')
    ? mainConfig.logDir.trim()
    : './logs';
  const logDir = isAbsolute(configuredLogDir)
    ? configuredLogDir
    : join((typeof mainConfig.baseDir === 'string' && mainConfig.baseDir !== '')
        ? mainConfig.baseDir : process.cwd(), configuredLogDir);

  // 熔断状态
  let breakerUntil = 0;
  let suppressedCount = 0; // 熔断期被抑制的技术日志行数
  let suppressedArchiveCount = 0; // 熔断期被抑制的 archive 行数（只计数）
  let lastConsoleFallbackAt = 0;
  let lastArchiveFallbackAt = 0;
  let directoryReady = false;

  // fd 槽位：kind -> { path, fd, bytes }。存 hold 上，热重载后
  // 新闭包接管同一批 fd（路径变了会在下次写时关旧开新）。
  if (!(hold.__loggerSlots instanceof Map)) { hold.__loggerSlots = new Map(); }
  const slots = hold.__loggerSlots;

  function ensureDirectory() {
    mkdirSync(logDir, { recursive: true, mode: 0o700 });
    directoryReady = true;
  }

  // 启动时就确保目录存在；失败不抛（进熔断，日志降级 console，服务照常启动）
  try {
    ensureDirectory();
  } catch (error) {
    directoryReady = false;
    breakerUntil = Date.now() + BREAKER_OPEN_MS;
    console.error('Failed to create log directory ' + logDir + ': ' +
      ((error && error.message) || String(error)) + ' (logging falls back to console)');
  }

  function dateString() {
    if (typeof core.getDateString === 'function') { return core.getDateString(); }
    const now = new Date();
    return (now.getFullYear() - 2000) + '-' + (now.getMonth() + 1) + '-' + now.getDate();
  }

  function timeString() {
    if (typeof core.getTimeString === 'function') { return core.getTimeString(); }
    const now = new Date();
    const pad = (value) => String(value).padStart(2, '0');
    return '[' + pad(now.getHours()) + ':' + pad(now.getMinutes()) + ':' + pad(now.getSeconds()) + ']';
  }

  // 去掉换行伪造与控制字符：\r \n 转义为字面量，其它 C0/DEL/C1
  // 控制字符与双向控制字符（U+061C、U+200E/200F、U+202A-202E、
  // U+2066-2069）替换为 �，防终端转义与双向文本欺骗。
  function sanitizeLine(text) {
    return String(text)
      .replace(/\r/g, '\\r')
      .replace(/\n/g, '\\n')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '�');
  }

  // 技术日志熔断降级：节流打原文 + 抑制计数
  function consoleFallback(line) {
    const now = Date.now();
    if (now - lastConsoleFallbackAt < CONSOLE_FALLBACK_INTERVAL_MS) {
      suppressedCount += 1;
      return;
    }
    lastConsoleFallbackAt = now;
    try {
      if (suppressedCount > 0) {
        console.error(line + ' (log file unavailable; ' + suppressedCount + ' earlier line(s) suppressed)');
        suppressedCount = 0;
      } else {
        console.error(line);
      }
    } catch (ignored) { /* console 也失败时无处可降级，静默 */ }
  }

  // archive 熔断降级：只打计数，绝不打原文（节流同上）
  function archiveFallback() {
    suppressedArchiveCount += 1;
    const now = Date.now();
    if (now - lastArchiveFallbackAt < CONSOLE_FALLBACK_INTERVAL_MS) {
      return;
    }
    lastArchiveFallbackAt = now;
    try {
      console.error('Archive log file unavailable; ' + suppressedArchiveCount +
        ' archive line(s) suppressed (content withheld)');
      suppressedArchiveCount = 0;
    } catch (ignored) { /* 静默 */ }
  }

  function closeSlot(kind) {
    const slot = slots.get(kind);
    if (slot && typeof slot.fd === 'number') {
      try { closeSync(slot.fd); } catch (ignored) { /* 已关闭/失效 */ }
    }
    slots.delete(kind);
  }

  // 打开（或复用）某类日志当前文件的 fd。跨天文件名变化、或文件
  // 超过上限需轮转时关旧开新；字节计数在打开时用 fstat 初始化，
  // 之后靠 writeSync 返回值累加，不再每行 stat。
  function openSlot(kind, filePath) {
    let slot = slots.get(kind);
    if (slot && slot.path === filePath && typeof slot.fd === 'number') {
      if (slot.bytes <= MAX_LOG_FILE_BYTES) { return slot; }
      // 轮转：关 fd -> rename 为 .1（覆盖旧 .1）-> 重新打开。
      // rename 失败不崩：继续追加写原文件（字节计数清零避免每行重试）。
      closeSlot(kind);
      try {
        renameSync(filePath, filePath + '.1');
      } catch (ignored) { /* 继续写原文件 */ }
      slot = null;
    } else if (slot) {
      // 跨天或 logDir 变化：关旧文件
      closeSlot(kind);
      slot = null;
    }

    const fd = openSync(filePath, 'a', 0o600);
    let bytes = 0;
    try {
      const stats = fstatSync(fd);
      bytes = stats.size;
      // 既有文件可能权限过宽，收紧到 0o600；失败忽略（不影响写入）
      if ((stats.mode & 0o077) !== 0) {
        try { chmodSync(filePath, 0o600); } catch (ignored) { /* 忽略 */ }
      }
    } catch (ignored) { /* fstat 失败按空文件计数 */ }
    slot = { path: filePath, fd, bytes };
    slots.set(kind, slot);
    return slot;
  }

  function writeLine(kind, filePath, line) {
    const now = Date.now();
    if (now < breakerUntil) {
      if (kind === 'archive') { archiveFallback(); }
      else { consoleFallback(line.trimEnd()); }
      return;
    }

    try {
      if (!directoryReady) { ensureDirectory(); }
      const slot = openSlot(kind, filePath);
      const buffer = Buffer.from(line, 'utf-8');
      let written = 0;
      while (written < buffer.length) {
        written += writeSync(slot.fd, buffer, written, buffer.length - written);
      }
      slot.bytes += written;
      if (breakerUntil !== 0) {
        // 熔断后首次写成功：报告恢复与期间被抑制的行数
        breakerUntil = 0;
        if (suppressedCount > 0 || suppressedArchiveCount > 0) {
          console.error('Log file writing recovered (' + suppressedCount +
            ' log line(s) and ' + suppressedArchiveCount + ' archive line(s) were suppressed)');
          suppressedCount = 0;
          suppressedArchiveCount = 0;
        }
      }
    } catch (error) {
      // 写失败：关掉可能已失效的 fd、打开熔断、降级 console，
      // 绝不 emit('error') 造成递归
      closeSlot(kind);
      directoryReady = false;
      breakerUntil = Date.now() + BREAKER_OPEN_MS;
      try {
        console.error('Failed to write log file ' + filePath + ': ' +
          ((error && error.message) || String(error)) + ' (falling back to console for 60s)');
      } catch (ignored) { /* 忽略 */ }
      if (kind === 'archive') { archiveFallback(); }
      else { consoleFallback(line.trimEnd()); }
    }
  }

  // 对象转字符串时按键名脱敏：键名含 passcode/password/salt/key
  // 的值一律替换为 [REDACTED]（嵌套对象同样处理）。
  function redactReplacer(key, value) {
    if (key !== '' && SENSITIVE_KEY.test(key)) { return '[REDACTED]'; }
    return value;
  }

  function contentToString(content) {
    if (content instanceof Error) {
      return content.stack || content.message || String(content);
    }
    if (Array.isArray(content)) {
      return content.map((part) => {
        if (part instanceof Error) { return part.stack || part.message || String(part); }
        if (part !== null && typeof part === 'object') {
          try { return JSON.stringify(part, redactReplacer); } catch (ignored) { return String(part); }
        }
        return String(part);
      }).join(' ');
    }
    if (content !== null && typeof content === 'object') {
      try { return JSON.stringify(content, redactReplacer); } catch (ignored) { return String(content); }
    }
    return String(content ?? '');
  }

  // 记录技术性日志
  core.log = function (level, content) {
    const numericLevel = Number.isFinite(level) ? level : core.LOG_LEVEL.LOG;
    const configuredLevel = (core.config && Number.isFinite(core.config.logLevel))
      ? core.config.logLevel : 0;
    if (numericLevel < configuredLevel) { return; }

    const prefix = LEVEL_PREFIX[numericLevel] || '[LOG] ';
    const line = timeString() + prefix + sanitizeLine(contentToString(content)) + '\n';
    writeLine('log', join(logDir, dateString() + '.log.txt'), line);
  };

  // 记录聊天和操作记录存档（格式与既有保持兼容）
  core.archive = function (logType, socket, logText) {
    let content = timeString() + String(logType ?? '') + ' ';
    if (socket) {
      const channel = (typeof socket.channel === 'string') ? socket.channel : '';
      const nick = (typeof socket.nick === 'string') ? socket.nick : '';
      if (typeof socket.trip === 'string') {
        content += channel + ' [' + socket.trip + ']' + nick + ': ' + String(logText ?? '');
      } else {
        content += channel + ' []' + nick + ': ' + String(logText ?? '');
      }
    } else {
      content += String(logText ?? '');
    }

    content = sanitizeLine(content) + '\n';
    writeLine('archive', join(logDir, dateString() + '.archive.txt'), content);
  };
}

export const priority = 2;
