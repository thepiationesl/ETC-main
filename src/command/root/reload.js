// 重载 ETO-Chat 几乎全部的代码
export async function run(hazel, core, hold, socket, data) {
  core.replyInfo('ROOT', '重载请求已接收。', socket);

  // 重载 ETO-Chat。reloadModules 以返回值报告成败（失败时不抛错），
  // 必须检查返回值：失败就如实回 RELOAD_FAILED，且不更新
  // lastReloadTime，不能把失败的重载报成完成。
  let ok;
  try {
    ok = await hazel.reloadModules(false);
  } catch (error) {
    let errorText = error && error.message ? error.message : String(error);

    // 写入存档并通知失败（不更新上次重载时间）
    core.archive('REL', socket, 'FAILED ' + errorText);
    core.replyWarn('RELOAD_FAILED', '重载失败：' + errorText, socket);
    return;
  }

  if (ok !== true) {
    core.archive('REL', socket, 'FAILED reloadModules returned ' + String(ok));
    core.replyWarn('RELOAD_FAILED', '重载失败：模块加载出错，旧代码与旧配置继续运行，详情见服务器日志。', socket);
    return;
  }

  // 记录重载时间
  hold.lastReloadTime = Date.now();

  // 写入存档并通知完成
  core.archive('REL', socket, 'OK');
  core.replyInfo('RELOAD_COMPLETE', '重载完成。', socket);

  // 重载可能带来了新配置（盐/口令/名单变化）：校准已 join 会话的权限，
  // 该过期的过期、该降权的降权。core 已是重载后的新对象，
  // recalibrateSessions 由 init/ws/session-recalibrate.js 提供；
  // 它自身幂等且不抛错，这里再兜一层，校准失败不推翻已成功的重载。
  try {
    if (typeof core.recalibrateSessions === 'function') {
      core.recalibrateSessions('reload');
    }
  } catch (error) {
    let errorText = error && error.message ? error.message : String(error);
    core.archive('SES', socket, 'recalibrate-failed reason=reload ' + errorText);
  }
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
