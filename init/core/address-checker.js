// 用于检查一个 IPv4 地址是否在指定的 CIDR 范围内
//
// CIDR 用 32 位整数运算（network/mask），mask 0-32 全部正确，
// 包括以前字符串裁剪法算错的 mask < 8。checkIP 恒返回 [bool, bool]；
// IPv6（及其它非 IPv4 输入）返回 [false, false]：不豁免也不拒绝，
// CIDR 规则仅适用于 IPv4。

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isIP } from 'node:net';

// 解析 IPv4 字符串为 32 位无符号整数，非法返回 null
function parseIPv4(ip) {
  if (typeof ip !== 'string') { return null; }
  let normalized = ip.trim();
  if (normalized.toLowerCase().startsWith('::ffff:')) {
    normalized = normalized.slice(7);
  }
  if (isIP(normalized) !== 4) { return null; }
  const parts = normalized.split('.');
  let value = 0;
  for (const part of parts) {
    value = ((value << 8) | Number(part)) >>> 0;
  }
  return value;
}

// 解析 CIDR 字符串为 { network, mask, prefix }，非法返回 null
function parseCIDR(item) {
  if (typeof item !== 'string') { return null; }
  const slashIndex = item.indexOf('/');
  if (slashIndex === -1) { return null; }
  const ipPart = item.slice(0, slashIndex).trim();
  const maskPart = item.slice(slashIndex + 1).trim();
  // 掩码必须是 0-32 的十进制整数（拒绝 "24abc"、"-1"、"33"、空串等）
  if (!/^(?:[0-9]|[12][0-9]|3[0-2])$/.test(maskPart)) { return null; }
  const prefix = Number(maskPart);
  const ipValue = parseIPv4(ipPart);
  if (ipValue === null) { return null; }
  const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
  return {
    network: (ipValue & mask) >>> 0,
    mask,
    prefix
  };
}

function isInList(ipValue, CIDRlist) {
  if (!Array.isArray(CIDRlist)) { return false; }
  for (const item of CIDRlist) {
    // 跳过热重载前旧格式残留等畸形条目，不抛错
    if (!item || !Number.isFinite(item.network) || !Number.isFinite(item.mask)) { continue; }
    if (((ipValue & item.mask) >>> 0) === (item.network >>> 0)) {
      return true;
    }
  }
  return false;
}

function addToList(list, cidr) {
  const exists = list.some((item) => item && item.network === cidr.network && item.mask === cidr.mask);
  if (!exists) { list.push(cidr); }
}

export async function run(hazel, core, hold) {
  if (!Array.isArray(hold.allowCIDRlist)) { hold.allowCIDRlist = []; }
  if (!Array.isArray(hold.denyCIDRlist)) { hold.denyCIDRlist = []; }

  // 读取允许的 CIDR 列表。文件缺失/不可读时抛明确错误（启动期就失败，
  // 而不是带着空列表继续跑）；逐行校验，畸形行 console.warn 后跳过。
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

    const parsedList = [];
    const lines = rawCIDRlist.split(/\r?\n/);
    lines.forEach((rawLine, index) => {
      const line = rawLine.trim();
      if (line === '' || line.startsWith('#')) { return; }
      const cidr = parseCIDR(line);
      if (!cidr) {
        console.warn('Ignoring malformed CIDR at ' + filePath + ':' + (index + 1) + ': ' + line);
        return;
      }
      addToList(parsedList, cidr);
    });

    hold.allowCIDRlist = parsedList;
    return parsedList.length;
  }

  // 检查 IPv4 地址是否在允许 / 禁止列表中，恒返回 [bool, bool]
  core.checkIP = function (ip) {
    const ipValue = parseIPv4(ip);
    if (ipValue === null) {
      // IPv6 / 畸形地址：不豁免也不拒绝
      return [false, false];
    }
    return [
      isInList(ipValue, hold.allowCIDRlist),
      isInList(ipValue, hold.denyCIDRlist)
    ];
  }

  core.allowCIDR = function (item) {
    const cidr = parseCIDR(item);
    if (!cidr) { return false; }
    if (!Array.isArray(hold.allowCIDRlist)) { hold.allowCIDRlist = []; }
    addToList(hold.allowCIDRlist, cidr);
    return true;
  }

  core.denyCIDR = function (item) {
    const cidr = parseCIDR(item);
    if (!cidr) { return false; }
    if (!Array.isArray(hold.denyCIDRlist)) { hold.denyCIDRlist = []; }
    addToList(hold.denyCIDRlist, cidr);
    return true;
  }
}

export const priority = 16;
