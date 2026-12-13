// 用于检查一个 IP 地址是否在指定的 CIDR 范围内（IPv4 与 IPv6）
//
// 底层用 node:net BlockList：hold.allowCIDRlist / hold.denyCIDRlist
// 都是 BlockList 实例（boot.js 与本模块都用 instanceof 判断形状，
// 热重载不清空既有 deny 列表；旧版数组形状在 run() 时迁移）。
// checkIP 恒返回 [bool, bool]（[在 allow 中, 在 deny 中]），
// 按地址族分族检查；::ffff:1.2.3.4 形式的映射地址同时按 IPv4 查。
// 非法地址返回 [false, false]：不豁免也不拒绝。

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BlockList, isIP } from 'node:net';

// 解析 CIDR 字符串为 { address, prefix, family }，非法返回 null。
// 掩码按地址族校验：IPv4 0-32，IPv6 0-128；拒绝 zone id 与畸形掩码。
function parseCIDR(item) {
  if (typeof item !== 'string') { return null; }
  const slashIndex = item.lastIndexOf('/');
  if (slashIndex === -1) { return null; }
  const ipPart = item.slice(0, slashIndex).trim();
  const maskPart = item.slice(slashIndex + 1).trim();
  if (ipPart.includes('%')) { return null; }
  const family = isIP(ipPart);
  if (family === 0) { return null; }
  // 掩码必须是十进制整数（拒绝 "24abc"、"-1"、空串等）
  if (!/^(?:0|[1-9][0-9]*)$/.test(maskPart)) { return null; }
  const prefix = Number(maskPart);
  const maxPrefix = (family === 4) ? 32 : 128;
  if (prefix > maxPrefix) { return null; }
  return {
    address: ipPart,
    prefix,
    family: (family === 4) ? 'ipv4' : 'ipv6'
  };
}

function addCIDR(list, cidr) {
  list.addSubnet(cidr.address, cidr.prefix, cidr.family);
}

// 把旧版数组形状（[{ network, mask, prefix }]，仅 IPv4）迁移为
// BlockList，热重载换代码时不丢既有 deny 条目；无法识别的条目跳过。
function toBlockList(value) {
  if (value instanceof BlockList) { return value; }
  const list = new BlockList();
  if (Array.isArray(value)) {
    for (const item of value) {
      if (!item || !Number.isFinite(item.network) || !Number.isFinite(item.mask)) { continue; }
      let prefix = 0;
      let mask = item.mask >>> 0;
      while (mask !== 0) { prefix += mask & 1; mask >>>= 1; }
      const network = item.network >>> 0;
      const address = [network >>> 24, (network >>> 16) & 0xff,
        (network >>> 8) & 0xff, network & 0xff].join('.');
      try {
        list.addSubnet(address, prefix, 'ipv4');
      } catch (ignored) { /* 畸形旧条目跳过 */ }
    }
  }
  return list;
}

// 在单个 BlockList 中查地址（分族；映射地址双查）
function isInList(ip, list) {
  if (!(list instanceof BlockList)) { return false; }
  let address = ip;
  const zoneIndex = address.indexOf('%');
  if (zoneIndex !== -1) { address = address.slice(0, zoneIndex); }
  const family = isIP(address);
  try {
    if (family === 4) {
      return list.check(address, 'ipv4');
    }
    if (family === 6) {
      if (list.check(address, 'ipv6')) { return true; }
      // ::ffff:1.2.3.4 映射形式再按 IPv4 查一次
      const lower = address.toLowerCase();
      if (lower.startsWith('::ffff:') && isIP(lower.slice(7)) === 4) {
        return list.check(lower.slice(7), 'ipv4');
      }
      return false;
    }
  } catch (ignored) {
    return false;
  }
  return false;
}

export async function run(hazel, core, hold) {
  hold.allowCIDRlist = toBlockList(hold.allowCIDRlist);
  hold.denyCIDRlist = toBlockList(hold.denyCIDRlist);

  // 读取允许的 CIDR 列表。文件缺失/不可读时抛明确错误（启动期就失败，
  // 而不是带着空列表继续跑）；逐行校验，畸形行 console.warn 后跳过。
  // 每次调用都从文件重建 allow 列表（运行时 allowCIDR 追加的条目
  // 如回环地址由 boot 在调用后重新添加）。
  core.loadAllowCIDR = function () {
    const mainConfig = hazel.mainConfig || {};
    if (typeof mainConfig.baseDir !== 'string' || typeof mainConfig.allowCIDRlistDir !== 'string') {
      throw new Error('Cannot load allow CIDR list: mainConfig.baseDir / allowCIDRlistDir is not configured');
    }
    const filePath = join(mainConfig.baseDir, mainConfig.allowCIDRlistDir);

    let rawCIDRlist;
    try {
      rawCIDRlist = readFileSync(filePath, { encoding: 'utf-8' });
    } catch (error) {
      throw new Error(
        'Failed to read allow CIDR list at ' + filePath + ': ' +
        ((error && error.message) || String(error)),
        { cause: error }
      );
    }

    const parsedList = new BlockList();
    const seen = new Set();
    const lines = rawCIDRlist.split(/\r?\n/);
    lines.forEach((rawLine, index) => {
      const line = rawLine.trim();
      if (line === '' || line.startsWith('#')) { return; }
      const cidr = parseCIDR(line);
      if (!cidr) {
        console.warn('Ignoring malformed CIDR at ' + filePath + ':' + (index + 1) + ': ' + line);
        return;
      }
      const key = cidr.family + ' ' + cidr.address.toLowerCase() + '/' + cidr.prefix;
      if (seen.has(key)) { return; }
      seen.add(key);
      addCIDR(parsedList, cidr);
    });

    hold.allowCIDRlist = parsedList;
    return seen.size;
  }

  // 检查 IP 地址是否在允许 / 禁止列表中，恒返回 [bool, bool]
  core.checkIP = function (ip) {
    if (typeof ip !== 'string' || isIP(ip.replace(/%.*$/, '')) === 0) {
      // 畸形地址：不豁免也不拒绝
      return [false, false];
    }
    return [
      isInList(ip, hold.allowCIDRlist),
      isInList(ip, hold.denyCIDRlist)
    ];
  }

  core.allowCIDR = function (item) {
    const cidr = parseCIDR(item);
    if (!cidr) { return false; }
    hold.allowCIDRlist = toBlockList(hold.allowCIDRlist);
    addCIDR(hold.allowCIDRlist, cidr);
    return true;
  }

  core.denyCIDR = function (item) {
    const cidr = parseCIDR(item);
    if (!cidr) { return false; }
    hold.denyCIDRlist = toBlockList(hold.denyCIDRlist);
    addCIDR(hold.denyCIDRlist, cidr);
    return true;
  }
}

export const priority = 16;
