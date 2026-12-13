// 管理员封禁某个 IP
import { isIP } from 'node:net';

// 把 ::ffff:1.2.3.4 形式的 IPv4 映射地址归一化为 1.2.3.4，便于比较
function normalizeIP(ip) {
  if (typeof ip == 'string' && ip.toLowerCase().startsWith('::ffff:') && isIP(ip.slice(7)) == 4) {
    return ip.slice(7);
  }
  return ip;
}

export async function run(hazel, core, hold, socket, data) {
  // 检查 IP 是否合法（支持 IPv4 与 IPv6）
  if (isIP(data.ip) == 0) {
    core.replyWarn('IP_INVALID', '您输入的 IP 不符合格式。', socket);
    return;
  }

  let normalizedIp = normalizeIP(data.ip);

  // 禁止封禁回环地址与自己的 IP
  if (normalizedIp == '127.0.0.1' || normalizedIp == '::1' || normalizedIp == normalizeIP(socket.remoteAddress)) {
    core.replyWarn('PERMISSION_DENIED', '越权操作：不能封禁回环地址或自己的 IP。', socket);
    return;
  }

  // 检查 IP 是否已经被封禁（按归一化形式比较，避免 ::ffff: 前缀绕过去重）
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

  // 封禁该 IP
  hold.bannedIPlist.push(data.ip);

  // 强制退出该 IP 上的全部用户（此时已确认其权限都低于自己）
  targetSockets.forEach((targetSocket) => {
    targetSocket.terminate();
  });

  // 通知全部管理员
  core.broadcastInfo(
    'BAN_IP',
    socket.nick + ' 封禁了 IP 地址 `' + data.ip + '`。',
    core.findSocketByLevel(4),
    { from: socket.nick, ip: data.ip }
  );

  // 写入存档
  core.archive('BIP', socket, data.ip);
}

// 通过 /banip <ip> 命令封禁某个 IP
export async function execByChat(hazel, core, hold, socket, line) {
  await run(hazel, core, hold, socket, { ip: line.slice(6).trim() });
}

export const name = 'banip';
export const requiredLevel = 4;
export const requiredData = ['ip'];
export const moduleType = 'ws-command';
