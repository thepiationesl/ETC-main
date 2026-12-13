// 便捷地回复客户端各种消息

export async function run(hazel, core, hold) {
  // extraData 只有是非 null 对象时才带上（typeof null === 'object' 是个坑，
  // 以前会发出 extraData: null）；warn/info 的形状保持不变。
  function hasExtraData(extraData) {
    return extraData !== null && typeof extraData === 'object';
  }

  // fields 是可选的顶层附加字段（如 invite 的 from/type，前端读的是
  // args.from 而非 extraData.from）。先展开 fields 再写 cmd/code/text/
  // extraData，保证附加字段永远盖不掉协议骨架字段。
  function buildPayload(cmd, code, text, extraData, fields) {
    const payload = (fields !== null && typeof fields === 'object' && !Array.isArray(fields))
      ? { ...fields }
      : {};
    payload.cmd = cmd;
    payload.code = code;
    payload.text = text;
    if (hasExtraData(extraData)) {
      payload.extraData = extraData;
    }
    return payload;
  }

  // 回复提示消息
  core.replyInfo = function (code, text, socket, extraData, fields) {
    core.reply(buildPayload('info', code, text, extraData, fields), socket);
  }

  // 回复警告消息
  core.replyWarn = function (code, text, socket, extraData, fields) {
    core.reply(buildPayload('warn', code, text, extraData, fields), socket);
  }

  // 广播提示消息
  core.broadcastInfo = function (code, text, sockets, extraData, fields) {
    core.broadcast(buildPayload('info', code, text, extraData, fields), sockets);
  }

  // 广播警告消息
  core.broadcastWarn = function (code, text, sockets, extraData, fields) {
    core.broadcast(buildPayload('warn', code, text, extraData, fields), sockets);
  }

  // 回复“命令格式不正确”的警告消息
  core.replyMalformedCommand = function (socket) {
    core.reply({ cmd: 'warn', code: 'MALFORMED_COMMAND', text: '命令格式不正确，请查阅帮助文档。' }, socket);
  }
}

export const priority = 16;
