// 重载 ETO-Chat 几乎全部的代码
export async function run(hazel, core, hold, socket, data) {
  core.replyInfo('ROOT', '重载请求已接收。', socket);

  // 重载 ETO-Chat
  try {
    await hazel.reloadModules(false);
  } catch (error) {
    let errorText = error && error.message ? error.message : String(error);

    // 写入存档并通知失败（不更新上次重载时间）
    core.archive('REL', socket, 'FAILED ' + errorText);
    core.replyWarn('RELOAD_FAILED', '重载失败：' + errorText, socket);
    return;
  }

  // 记录重载时间
  hold.lastReloadTime = Date.now();

  // 写入存档并通知完成
  core.archive('REL', socket, 'OK');
  core.replyInfo('RELOAD_COMPLETE', '重载完成。', socket);
}

// 使用 /reload 重载 ETO-Chat
export async function execByChat(hazel, core, hold, socket, line) {
  if (line.trim() == '/reload') {
    await run(hazel, core, hold, socket);
  } else {
    core.replyMalformedCommand(socket);
    return;
  }
}

export const name = 'reload';
export const requiredLevel = 10;
export const requiredData = [];
export const moduleType = 'ws-command';
