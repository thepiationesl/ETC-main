// 提权至 root 权限
import { createHash, timingSafeEqual } from 'crypto';

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest();
}

// 全站 elevate 节流：单 IP 的 checkAddress 挡不住分布式/换 IP 猜口令，
// 所以在 hold 上记全站失败时间窗——10 分钟内失败 ≥20 次，全站 elevate
// 冷却 5 分钟（冷却期内连正确口令也拒绝，代价是管理员也要等，换取
// 猜口令速率被压到可忽略）。状态放 hold，模块 reload 后不丢失。
const ELEVATE_FAILURE_WINDOW_MS = 10 * 60 * 1000;
const ELEVATE_FAILURE_LIMIT = 20;
const ELEVATE_COOLDOWN_MS = 5 * 60 * 1000;

function elevateThrottleState(hold) {
  if (!Array.isArray(hold.__etcElevateFailures)) {
    hold.__etcElevateFailures = [];
  }
  if (!Number.isFinite(hold.__etcElevateCooldownUntil)) {
    hold.__etcElevateCooldownUntil = 0;
  }
  return hold;
}

function pruneFailures(hold, now) {
  const cutoff = now - ELEVATE_FAILURE_WINDOW_MS;
  hold.__etcElevateFailures = hold.__etcElevateFailures
    .filter((time) => Number.isFinite(time) && time > cutoff);
}

export async function run(hazel, core, hold, socket, data) {
  elevateThrottleState(hold);
  const now = Date.now();
  pruneFailures(hold, now);

  // 冷却期内一律拒绝，且回与口令错误完全相同的 ELEVATE_FAILED，
  // 不向尝试者泄漏“现在是冷却而非口令错”的状态差异。
  if (now < hold.__etcElevateCooldownUntil) {
    core.checkAddress(socket.remoteAddress, 200);
    core.replyWarn('ELEVATE_FAILED', '提权失败：root 密码不正确。', socket);
    core.archive('ERT', socket, 'failed-cooldown');
    return;
  }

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

    // 计入全站失败窗；达阈值则进入冷却并 archive 告警。
    // 成功不清空失败窗：一次合法提权不该替猜口令者重置计数。
    hold.__etcElevateFailures.push(now);
    pruneFailures(hold, now);
    if (hold.__etcElevateFailures.length >= ELEVATE_FAILURE_LIMIT) {
      hold.__etcElevateCooldownUntil = now + ELEVATE_COOLDOWN_MS;
      hold.__etcElevateFailures = [];
      core.archive('ERT', socket,
        'elevate-cooldown failures>=' + ELEVATE_FAILURE_LIMIT +
        ' windowMs=' + ELEVATE_FAILURE_WINDOW_MS +
        ' cooldownMs=' + ELEVATE_COOLDOWN_MS);
    }
    return;
  }

  // 提权。记下 elevate 前的 trip 与口令指纹，供会话校准
  // （init/ws/session-recalibrate.js）在口令轮换后把本会话降回原身份；
  // 指纹算法 sha256(rootPasscode) hex，须与校准侧保持一致。
  // 已是 ROOT 时重复 elevate 不覆盖最初的 tripBeforeElevate。
  if (socket.permission !== 'ROOT' && socket.trip !== '/ROOT/') {
    socket.tripBeforeElevate = (typeof socket.trip === 'string') ? socket.trip : null;
  } else if (typeof socket.tripBeforeElevate !== 'string' && socket.tripBeforeElevate !== null) {
    socket.tripBeforeElevate = null;
  }
  socket.__etcRootFingerprint = sha256(rootPasscode).toString('hex');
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
