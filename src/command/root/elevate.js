// 提权至 root 权限
import { createHash, timingSafeEqual } from 'crypto';

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest();
}

export async function run(hazel, core, hold, socket, data) {
  // 验证输入的 root 密码：比较两边 sha256 的恒定时间比较，
  // 不做明文 ===；空 passcode / 空配置一律失败（fail closed）
  const passcode = typeof data.passcode == 'string' ? data.passcode : '';
  const rootPasscode = typeof core.config.rootPasscode == 'string' ? core.config.rootPasscode : '';
  const ok = passcode.length > 0
    && rootPasscode.length > 0
    && timingSafeEqual(sha256(passcode), sha256(rootPasscode));

  if (!ok) {
    // 失败惩罚计入频率限制（不再用 12000000 分毒化该 IP）
    core.checkAddress(socket.remoteAddress, 200);
    core.replyWarn('ELEVATE_FAILED', '提权失败：root 密码不正确。', socket);
    // 记录失败事件（不记录 passcode 本身）
    core.archive('ERT', socket, 'failed');
    return;
  }

  // 提权
  socket.trip = '/ROOT/';
  socket.permission = 'ROOT';
  socket.level = core.config.level.root;

  // 向该用户发送成功消息
  core.replyInfo('PERMISSION_UPDATE', '您的权限已更新。', socket,
    { level: socket.level, utype: socket.permission });

  // 写入存档
  core.archive('ERT', socket, '');
}

// 用户使用 /elevate passcode 提权
export async function execByChat(hazel, core, hold, socket, line) {
  await run(hazel, core, hold, socket, { passcode: line.slice(8).trim() });
}

export const name = 'elevate';
export const requiredLevel = 1;
export const requiredData = ['passcode'];
export const moduleType = 'ws-command';
