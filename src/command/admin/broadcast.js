// 向在线的所有用户广播消息
export async function run(hazel, core, hold, socket, data) {
  // 空广播直接拒绝，不发送也不存档
  if (typeof data.text != 'string' || data.text.trim().length == 0) {
    core.replyWarn('BROADCAST_EMPTY', '广播内容不能为空。', socket);
    return;
  }

  core.broadcast({
    cmd: 'info',
    code: 'BROADCAST',
    trip: 'BODCST',
    text: data.text,
  }, core.findSocketByLevel(core.config.level.user));

  // 写入存档
  core.archive('BOD', socket, data.text);
}

// 用户使用 /broadcast xxxxxx 广播消息
export async function execByChat(hazel, core, hold, socket, line) {
  let text = line.slice(10).trim();

  // 如果没有输入消息内容
  if (text.length == 0) {
    core.replyMalformedCommand(socket);
    return;
  }

  await run(hazel, core, hold, socket, { text });
}

export const name = 'broadcast';
export const requiredLevel = 4;
export const requiredData = ['text'];
export const moduleType = 'ws-command';
