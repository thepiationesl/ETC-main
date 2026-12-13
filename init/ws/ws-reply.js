// 便捷地回复客户端各种消息

export async function run(hazel, core, hold) {
  // extraData 只有是非 null 对象时才带上（typeof null === 'object' 是个坑，
  // 以前会发出 extraData: null）；warn/info 的形状保持不变。
  function hasExtraData(extraData) {
    return extraData !== null && typeof extraData === 'object';
  }

  // 回复提示消息
  core.replyInfo = function (code, text, socket, extraData) {
    if (hasExtraData(extraData)) {
      core.reply({ cmd: 'info', code, text, extraData }, socket);
    } else {
      core.reply({ cmd: 'info', code, text }, socket);
    }
  }

  // 回复警告消息
  core.replyWarn = function (code, text, socket, extraData) {
    if (hasExtraData(extraData)) {
      core.reply({ cmd: 'warn', code, text, extraData }, socket);
    } else {
      core.reply({ cmd: 'warn', code, text }, socket);
    }
  }

  // 广播提示消息
  core.broadcastInfo = function (code, text, sockets, extraData) {
    if (hasExtraData(extraData)) {
      core.broadcast({ cmd: 'info', code, text, extraData }, sockets);
    } else {
      core.broadcast({ cmd: 'info', code, text }, sockets);
    }
  }

  // 广播警告消息
  core.broadcastWarn = function (code, text, sockets, extraData) {
    if (hasExtraData(extraData)) {
      core.broadcast({ cmd: 'warn', code, text, extraData }, sockets);
    } else {
      core.broadcast({ cmd: 'warn', code, text }, sockets);
    }
  }

  // 回复“命令格式不正确”的警告消息
  core.replyMalformedCommand = function (socket) {
    core.reply({ cmd: 'warn', code: 'MALFORMED_COMMAND', text: '命令格式不正确，请查阅帮助文档。' }, socket);
  }
}

export const priority = 16;
