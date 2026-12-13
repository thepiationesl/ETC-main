// 首页公开信息：公共频道列表与公告位
//
// 借鉴 hack.chat 首页的公共频道列表（频道名 + 实时人数）与
// crosst.chat 的首页公告区。getinfo 与 getchannels 共用这里的
// 两个 helper，保证两处下发的数据口径完全一致。

// 公共频道列表上限（按人数降序截取）
const MAX_PUBLIC_CHANNELS = 50;
// 首页公告长度上限（字符）
const MAX_NOTICE_LENGTH = 500;
// getchannels 结果缓存时长：首页轮询不必每次全表扫描
const PUBLIC_CHANNELS_CACHE_MS = 1000;

export async function run(hazel, core, hold) {
  // 公共频道列表：[{ name, count }]，按人数降序（人数相同按频道名升序，
  // 保证下发顺序确定），上限 50。
  // 隐私：Pri_ 开头的随机私聊房（invite 生成）绝不列出；只列有人
  // （可见用户数 > 0）的频道，隐身用户不计数，避免泄漏其存在。
  core.getPublicChannels = function () {
    const channels = [];
    // 全站锁定（lockAllChannels）时所有频道都进不去，首页不列
    if (hold.lockAllChannels === true) { return channels; }
    if (hold.channel instanceof Map) {
      for (const [name, channel] of hold.channel) {
        // Pri_ 私房大小写不敏感过滤（pri_/PRI_ 同样是私房口径）
        if (typeof name !== 'string' || /^pri_/i.test(name)) { continue; }
        // 锁定频道不列：列出来也进不去，还泄漏其存在与人数
        if (channel && channel.isLocked === true) { continue; }
        if (!channel || !channel.socketList ||
            typeof channel.socketList.forEach !== 'function') { continue; }
        let count = 0;
        channel.socketList.forEach((socket) => {
          if (socket && socket.isInvisible !== true) { count++; }
        });
        if (count > 0) {
          channels.push({ name, count });
        }
      }
    }
    channels.sort((a, b) => (b.count - a.count) ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return channels.slice(0, MAX_PUBLIC_CHANNELS);
  };

  // getchannels 专用 1s 缓存版：首页多连接轮询时合并全表扫描。
  // getinfo 仍走上面的实时版（访问即刷新，口径不变）。
  // 返回副本，调用方改动不污染缓存。
  let publicChannelsCache = { at: 0, value: null };
  core.getPublicChannelsCached = function () {
    const now = Date.now();
    if (!publicChannelsCache.value ||
        now - publicChannelsCache.at >= PUBLIC_CHANNELS_CACHE_MS) {
      publicChannelsCache = { at: now, value: core.getPublicChannels() };
    }
    return publicChannelsCache.value.map((c) => ({ name: c.name, count: c.count }));
  };

  // 首页公告：来自环境变量 ETC_NOTICE，未设置时为空字符串，
  // 长度上限 500 字符（按码点截断，不切碎代理对）。
  // 每次调用都现读环境变量，改公告只需改环境后重启/重载即可生效口径一致。
  core.getNotice = function () {
    const notice = process.env.ETC_NOTICE;
    if (typeof notice !== 'string' || notice.length === 0) { return ''; }
    return Array.from(notice).slice(0, MAX_NOTICE_LENGTH).join('');
  };
}

export const priority = 16;
