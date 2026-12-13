// 首页公开信息：公共频道列表与公告位
//
// 借鉴 hack.chat 首页的公共频道列表（频道名 + 实时人数）与
// crosst.chat 的首页公告区。getinfo 与 getchannels 共用这里的
// 两个 helper，保证两处下发的数据口径完全一致。

// 公共频道列表上限（按人数降序截取）
const MAX_PUBLIC_CHANNELS = 50;
// 首页公告长度上限（字符）
const MAX_NOTICE_LENGTH = 500;

export async function run(hazel, core, hold) {
  // 公共频道列表：[{ name, count }]，按人数降序（人数相同按频道名升序，
  // 保证下发顺序确定），上限 50。
  // 隐私：Pri_ 开头的随机私聊房（invite 生成）绝不列出；只列有人
  // （可见用户数 > 0）的频道，隐身用户不计数，避免泄漏其存在。
  core.getPublicChannels = function () {
    const channels = [];
    if (hold.channel instanceof Map) {
      for (const [name, channel] of hold.channel) {
        if (typeof name !== 'string' || name.startsWith('Pri_')) { continue; }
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
