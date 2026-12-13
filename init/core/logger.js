// 日志记录器
//
// 职责划分：日志目录由本模块负责创建（boot.js 不重复做）。
// - 目录 mkdir recursive mode 0o700，文件 mode 0o600
// - 写失败只降级到 console 并熔断一段时间，绝不 emit('error')
//   （以前 emit error 会被 handle-error 接住再写日志，写失败就递归）
// - 日志行去掉换行/控制字符，防换行伪造与终端转义注入
// - 单文件超过 10MB 时轮转：rename 为 <文件>.1 再继续写，失败不崩
// - archive 保持既有格式（时间+类型+频道+[trip]nick: 文本，换行转义为 \n）
// 仍是同步写（保持顺序与落盘语义）；体积已由轮转和上层限流约束。

import { chmodSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

const MAX_LOG_FILE_BYTES = 10 * 1024 * 1024;
const BREAKER_OPEN_MS = 60000; // 写失败后熔断 60 秒，期间不重试文件写
const CONSOLE_FALLBACK_INTERVAL_MS = 5000; // 熔断期 console 降级输出节流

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
  let suppressedCount = 0;
  let lastConsoleFallbackAt = 0;
  let directoryReady = false;
  const modeEnsuredFiles = new Set();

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

  // 去掉换行伪造与控制字符：\r \n 转义为字面量，其它 C0/DEL 控制字符替换为 �
  function sanitizeLine(text) {
    return String(text)
      .replace(/\r/g, '\\r')
      .replace(/\n/g, '\\n')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '�');
  }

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

  // 简单大小轮转：超过 10MB rename 为 .1（覆盖旧 .1）。失败不崩，
  // 返回 false 时调用方继续尝试追加写，写失败会进熔断。
  function rotateIfNeeded(filePath) {
    try {
      const stats = statSync(filePath);
      if (stats.size > MAX_LOG_FILE_BYTES) {
        renameSync(filePath, filePath + '.1');
        modeEnsuredFiles.delete(filePath);
      }
    } catch (error) {
      if (error && error.code === 'ENOENT') { return; } // 文件还不存在，无需轮转
      // 轮转失败不崩：继续写原文件
    }
  }

  function writeLine(filePath, line) {
    const now = Date.now();
    if (now < breakerUntil) {
      consoleFallback(line.trimEnd());
      return;
    }

    try {
      if (!directoryReady) { ensureDirectory(); }
      rotateIfNeeded(filePath);
      writeFileSync(filePath, line, { encoding: 'utf-8', flag: 'a', mode: 0o600 });
      if (!modeEnsuredFiles.has(filePath)) {
        modeEnsuredFiles.add(filePath);
        // 既有文件可能权限过宽，收紧到 0o600；失败忽略（不影响写入）
        try {
          const stats = statSync(filePath);
          if ((stats.mode & 0o077) !== 0) { chmodSync(filePath, 0o600); }
        } catch (ignored) { /* 忽略 */ }
      }
      if (breakerUntil !== 0) {
        // 熔断后首次写成功：报告恢复与期间被抑制的行数
        breakerUntil = 0;
        if (suppressedCount > 0) {
          console.error('Log file writing recovered (' + suppressedCount + ' line(s) were suppressed)');
          suppressedCount = 0;
        }
      }
    } catch (error) {
      // 写失败：打开熔断、降级 console，绝不 emit('error') 造成递归
      directoryReady = false;
      breakerUntil = Date.now() + BREAKER_OPEN_MS;
      try {
        console.error('Failed to write log file ' + filePath + ': ' +
          ((error && error.message) || String(error)) + ' (falling back to console for 60s)');
      } catch (ignored) { /* 忽略 */ }
      consoleFallback(line.trimEnd());
    }
  }

  function contentToString(content) {
    if (content instanceof Error) {
      return content.stack || content.message || String(content);
    }
    if (Array.isArray(content)) {
      return content.map((part) => {
        if (part instanceof Error) { return part.stack || part.message || String(part); }
        if (part !== null && typeof part === 'object') {
          try { return JSON.stringify(part); } catch (ignored) { return String(part); }
        }
        return String(part);
      }).join(' ');
    }
    if (content !== null && typeof content === 'object') {
      try { return JSON.stringify(content); } catch (ignored) { return String(content); }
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
    writeLine(join(logDir, dateString() + '.log.txt'), line);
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
    writeLine(join(logDir, dateString() + '.archive.txt'), content);
  };
}

export const priority = 2;
