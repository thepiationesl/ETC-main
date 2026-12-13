// 首页服务器信息：版本、在线连接数、公共频道列表与公告位。
// channels 只含有人且非 Pri_ 开头的频道（[{ name, count }]，人数降序、
// 上限 50）；notice 来自环境变量 ETC_NOTICE（未设置为空字符串，上限 500）。
// 只想刷新频道列表/公告时可用 getchannels（不关连接）。
export async function run(hazel, core, hold, socket, data) {
  // 频率限制器计数
  core.checkAddress(socket.remoteAddress, 2);

  // 回复客户端简易的服务器信息
  core.reply({
    cmd: 'setinfo',
    ver: core.config.version,
    online: hold.wsServer._server._connections,
    channels: core.getPublicChannels(),
    notice: core.getNotice(),
  }, socket);

  // 之后断开连接
  socket.close();

  // 因为访问一次首页就会触发一次 getinfo
  // 所以使用这个命令的数量约等于首页访问量
  core.increaseState('homepage-visit');

  // 写入存档
  core.archive('VHP', null, socket.remoteAddress);
}

export const name = 'getinfo';
export const requiredLevel = 0;
export const requiredData = [];
export const moduleType = 'ws-command';
