// 获取公共频道列表（首页用，借鉴 hack.chat 首页公共频道 + 实时人数）
//
// 协议：客户端发 { cmd: 'getchannels' }，服务器回
//   { cmd: 'publicchannels', channels: [{ name, count }], notice, time }
// channels 只含有人且非 Pri_ 开头的频道，按人数降序、上限 50；
// notice 与 getinfo 的 notice 同口径（ETC_NOTICE，未设置为空字符串）。
// 与 getinfo 不同，本命令不关闭连接，首页可复用同一连接轮询刷新。
export async function run(hazel, core, hold, socket, data) {
  // 频率限制器计数（与 getinfo 相同）
  core.checkAddress(socket.remoteAddress, 2);

  core.reply({
    cmd: 'publicchannels',
    // 1s 缓存版（public-info 层），首页轮询不每次全表扫描
    channels: (typeof core.getPublicChannelsCached === 'function')
      ? core.getPublicChannelsCached()
      : core.getPublicChannels(),
    notice: core.getNotice(),
  }, socket);

  // 首页连接靠轮询 getchannels 保活：成功后延后未 join 截止，
  // 避免首页开久了被 60s 未 join 回收误杀（只延后发过本命令的连接）
  if (typeof socket.__etcExtendJoinDeadline === 'function') {
    socket.__etcExtendJoinDeadline();
  }
}

export const name = 'getchannels';
export const requiredLevel = 0;
export const requiredData = [];
export const moduleType = 'ws-command';
