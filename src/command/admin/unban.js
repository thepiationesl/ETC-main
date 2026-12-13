// 解封某个 IP 地址或识别码（trip）
//
// 参数是合法 IP 时走 IP 名单（hold.bannedIPlist，按规范化形式比较，
// 展开/压缩/::ffff: 写法等价）；是合法 trip 时走 trip 名单
// （hold.bannedTrips）；两者都不是则拒绝。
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
  const address = (typeof data.address === 'string') ? data.address.trim() : '';

  if (isIP(address) !== 0) {
    let normalizedAddress = normalizeIP(address);
    if (!Array.isArray(hold.bannedIPlist)) { hold.bannedIPlist = []; }

    // 如果该 IP 地址不在封禁列表中
    if (!hold.bannedIPlist.some((bannedIp) => normalizeIP(bannedIp) == normalizedAddress)) {
      core.replyMalformedCommand(socket);
      return;
    }

    // 解封该 IP 地址（删全部匹配项，包括重复项与不同写法）
    hold.bannedIPlist = hold.bannedIPlist.filter((bannedIp) => normalizeIP(bannedIp) != normalizedAddress);

    // 通知全部管理员
    core.broadcastInfo(
      'UNBAN_IP',
      socket.nick + ' 解封了 IP 地址 `' + normalizedAddress + '`。',
      core.findSocketByLevel(core.config.level.admin),
      { from: socket.nick, address: normalizedAddress, dimension: 'ip' }
    );

    // 写入存档
    core.archive('UNB', socket, normalizedAddress);
    return;
  }

  const tripFormatOk = (typeof core.verifyTrip === 'function')
    ? core.verifyTrip(address)
    : /^[a-zA-Z0-9+/]{6}$/.test(address);
  const reserved = (typeof core.isReservedTrip === 'function')
    ? core.isReservedTrip(address)
    : (address === '/ROOT/' || address === '/Time/' || address === 'BODCST');

  if (tripFormatOk && !reserved) {
    if (!(hold.bannedTrips instanceof Set)) { hold.bannedTrips = new Set(); }

    // 如果该识别码不在封禁列表中
    if (!hold.bannedTrips.has(address)) {
      core.replyMalformedCommand(socket);
      return;
    }

    hold.bannedTrips.delete(address);

    // 通知全部管理员
    core.broadcastInfo(
      'UNBAN_TRIP',
      socket.nick + ' 解封了识别码 `' + address + '`。',
      core.findSocketByLevel(core.config.level.admin),
      { from: socket.nick, address, trip: address, dimension: 'trip' }
    );

    // 写入存档
    core.archive('UNB', socket, 'trip:' + address);
    return;
  }

  // 既不是合法 IP 也不是合法 trip
  core.replyWarn('IP_INVALID', '您输入的既不是合法 IP，也不是合法识别码（trip）。', socket);
}

// 通过 /unban <IP|trip> 命令解封某个 IP 地址或识别码
export async function execByChat(hazel, core, hold, socket, line) {
  let address = line.slice(6).trim();

  // 运行命令
  await run(hazel, core, hold, socket, { address });
}

export const name = 'unban';
export const requiredLevel = 4;
export const requiredData = ['address'];
export const moduleType = 'ws-command';
