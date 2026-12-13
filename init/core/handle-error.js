// 处理服务器遇到的所有错误
export async function run(hazel, core, hold) {
  // 移除 error 事件的默认监听器
  hazel.removeAllListeners('error');

  // 把任意抛物安全地转成字符串：非 Error（字符串/null/普通对象等）
  // 也不会因为 .stack 不存在而二次抛错
  function describeError(error) {
    if (error instanceof Error) {
      return error.stack || (error.name + ': ' + error.message);
    }
    if (typeof error === 'string') { return error; }
    try {
      // 与 logger 一致的键名脱敏：抛出的对象里若带口令/盐不进日志
      const json = JSON.stringify(error, (key, value) =>
        (key !== '' && /(passcode|password|salt|key)/i.test(key)) ? '[REDACTED]' : value);
      if (typeof json === 'string') { return json; }
    } catch (ignored) { /* 循环引用等，落到 String() */ }
    try {
      return String(error);
    } catch (ignored) {
      return '[unprintable error]';
    }
  }

  function safeLog(parts) {
    try {
      if (typeof core.log === 'function' && core.LOG_LEVEL) {
        core.log(core.LOG_LEVEL.ERROR, parts);
      }
    } catch (ignored) { /* 日志失败不能让错误处理再抛错 */ }
  }

  // 添加自定义的 error 事件监听器
  hazel.on('error', (error, arg1) => {
    try {
      // 生成 8 位随机十六进制字符串作为错误 ID
      const id = Math.random().toString(16).slice(2, 10).padEnd(8, '0');
      const description = describeError(error);

      // 打印错误内容
      console.error('----------\nSERVER ERROR #' + id + ' CATCHED AT ' + new Date().toTimeString());
      console.error(description.split('\n').slice(0, 4).join('\n'));

      // 如果 arg1 是一个 socket 对象，将错误信息发送给客户端。
      // 用鸭子类型判断（有 send 且有 readyState），不依赖 constructor.name，
      // 热重载/类替换后依然成立；回包字段统一用 extraData。
      const looksLikeSocket = arg1 !== null && typeof arg1 === 'object' &&
        typeof arg1.send === 'function' && 'readyState' in arg1;
      if (looksLikeSocket && arg1.readyState === 1 /* OPEN */) {
        try {
          arg1.send(JSON.stringify({
            cmd: 'warn',
            code: 'SERVER_ERROR',
            text: '# dx_xb\n服务器遇到了一个错误，无法执行其应有的功能。\n您可以将错误 ID `#' + id + '` 提交给管理员帮助我们查明情况。',
            extraData: { id },
            time: Date.now()
          }));
        } catch (ignored) { /* 发送失败不影响记日志 */ }
        // 将 socket 信息写入日志
        safeLog([
          'SERVER ERROR #' + id,
          'FROM', arg1.remoteAddress ?? '', '(' + (arg1.permission ?? '') + ')[' + (arg1.trip ?? '') + ']',
          arg1.nick ?? '', arg1.channel ?? '',
        ]);
      }

      // 记日志
      safeLog([
        'SERVER ERROR #' + id,
        description,
        '----------'
      ]);
    } catch (handlerError) {
      // 错误处理程序自身发生错误，打印错误内容（同样兼容非 Error 抛物）
      try {
        console.error('----------\nERROR HANDLER ERROR CATCHED AT ' + new Date().toTimeString());
        console.error(describeError(handlerError).split('\n').slice(0, 4).join('\n'));
      } catch (ignored) { /* 最后兜底：什么都不做，也不能再抛 */ }
    }
  });
}

export const priority = -1;
