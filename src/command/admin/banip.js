// 管理员封禁某个 IP（名单中存规范化形式，见 normalizeIP）
import { isIP } from 'node:net';

// 规范化 IP 字符串：IPv4 去掉多余前导零；IPv6 展开后重新压缩
// （小写、无前导零、最长零段压成 ::）；IPv4 映射地址
// （::ffff:1.2.3.4 / ::ffff:0102:0304）归一化为 IPv4 形式。
// 非法输入原样返回（调用方先用 isIP 校验）。
function normalizeIP(ip) {
  if (typeof ip !== 'string') { return ip; }
  const family = isIP(ip);
  if (family === 4) {
    return ip.split('.').map((part) => String(Number(part))).join('.');
  }
  if (family !== 6) { return ip; }

  // 展开为 8 组 16 位整数（处理 :: 与尾部内嵌 IPv4）
  let text = ip.toLowerCase();
  const zoneIndex = text.indexOf('%');
  if (zoneIndex !== -1) { text = text.slice(0, zoneIndex); }
  let embeddedV4 = null;
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    embeddedV4 = tail.split('.').map((part) => Number(part));
    text = text.slice(0, lastColon + 1) + '0:0';
  }
  const halves = text.split('::');
  let groups;
  if (halves.length === 2) {
    const left = halves[0] === '' ? [] : halves[0].split(':');
    const right = halves[1] === '' ? [] : halves[1].split(':');
    const missing = 8 - left.length - right.length;
    groups = left.concat(Array(Math.max(missing, 0)).fill('0'), right);
  } else {
    groups = text.split(':');
  }
  const values = groups.map((group) => parseInt(group || '0', 16));
  if (embeddedV4) {
    values[6] = (embeddedV4[0] << 8) | embeddedV4[1];
    values[7] = (embeddedV4[2] << 8) | embeddedV4[3];
  }
  if (values.length !== 8 || values.some((value) => !Number.isFinite(value))) {
    return ip.toLowerCase();
  }

  // IPv4 映射地址归一化为 IPv4
  if (values[0] === 0 && values[1] === 0 && values[2] === 0 &&
      values[3] === 0 && values[4] === 0 && values[5] === 0xffff) {
    return [values[6] >> 8, values[6] & 0xff, values[7] >> 8, values[7] & 0xff].join('.');
  }

  // 找最长的连续零段（至少 2 组）压成 ::
  let bestStart = -1;
  let bestLength = 0;
  let currentStart = -1;
  let currentLength = 0;
  for (let i = 0; i < 8; i++) {
    if (values[i] === 0) {
      if (currentStart === -1) { currentStart = i; currentLength = 1; }
      else { currentLength += 1; }
      if (currentLength > bestLength) { bestStart = currentStart; bestLength = currentLength; }
    } else {
      currentStart = -1;
      currentLength = 0;
    }
  }
  const hex = values.map((value) => value.toString(16));
  if (bestLength < 2) { return hex.join(':'); }
  const left = hex.slice(0, bestStart).join(':');
  const right = hex.slice(bestStart + bestLength).join(':');
  return left + '::' + right;
}

export async function run(hazel, core, hold, socket, data) {
  // 检查 IP 是否合法（支持 IPv4 与 IPv6）
  if (isIP(data.ip) == 0) {
    core.replyWarn('IP_INVALID', '您输入的 IP 不符合格式。', socket);
    return;
  }

  let normalizedIp = normalizeIP(data.ip);

  // 禁止封禁回环地址（127.0.0.0/8 与 ::1）与自己的 IP
  if (normalizedIp.startsWith('127.') || normalizedIp == '::1' ||
      normalizedIp == normalizeIP(socket.remoteAddress)) {
    core.replyWarn('PERMISSION_DENIED', '越权操作：不能封禁回环地址或自己的 IP。', socket);
    return;
  }

  if (!Array.isArray(hold.bannedIPlist)) { hold.bannedIPlist = []; }

  // 检查 IP 是否已经被封禁（按规范化形式比较，展开/压缩写法等价）
  if (hold.bannedIPlist.some((bannedIp) => normalizeIP(bannedIp) == normalizedIp)) {
    core.replyMalformedCommand(socket);
    return;
  }

  // 层级保护：该 IP 上有权限不低于自己的在线用户时拒绝封禁
  let targetSockets = [];
  hold.wsServer.clients.forEach((targetSocket) => {
    if (normalizeIP(targetSocket.remoteAddress) == normalizedIp) {
      targetSockets.push(targetSocket);
    }
  });
  if (targetSockets.some((targetSocket) => targetSocket.level >= socket.level)) {
    core.replyWarn('PERMISSION_DENIED', '越权操作：不能封禁权限不低于您的用户所在的 IP。', socket);
    return;
  }

  // 封禁该 IP（存规范化形式）
  hold.bannedIPlist.push(normalizedIp);

  // 强制退出该 IP 上的全部用户（此时已确认其权限都低于自己）
  targetSockets.forEach((targetSocket) => {
    targetSocket.terminate();
  });

  // 通知全部管理员
  core.broadcastInfo(
    'BAN_IP',
    socket.nick + ' 封禁了 IP 地址 `' + normalizedIp + '`。',
    core.findSocketByLevel(core.config.level.admin),
    { from: socket.nick, ip: normalizedIp }
  );

  // 写入存档
  core.archive('BIP', socket, normalizedIp);
}

// 通过 /banip <ip> 命令封禁某个 IP
export async function execByChat(hazel, core, hold, socket, line) {
  await run(hazel, core, hold, socket, { ip: line.slice(6).trim() });
}

export const name = 'banip';
export const requiredLevel = 4;
export const requiredData = ['ip'];
export const moduleType = 'ws-command';
