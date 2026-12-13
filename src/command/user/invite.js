// 向聊天室内的某个用户发出邀请到某个聊天室
import { randomBytes } from 'crypto';

// 私房名后缀：crypto 随机、固定 12 位 base36（0-9a-z）。
// Math.random 可预测，私房名等于房间口令，必须用 CSPRNG；
// 拒绝采样（只取 <252 的字节，252=36*7）避免取模偏差。
const BASE36 = '0123456789abcdefghijklmnopqrstuvwxyz';

function randomChannelSuffix() {
  let suffix = '';
  while (suffix.length < 12) {
    for (const byte of randomBytes(24)) {
      if (byte >= 252) { continue; }
      suffix += BASE36[byte % 36];
      if (suffix.length === 12) { break; }
    }
  }
  return suffix;
}

export async function run(hazel, core, hold, socket, data) {
  // 频率计数器计数
  core.checkAddress(socket.remoteAddress, 5);

  // 检查用户是否可以发送消息
  if (!core.canSpeak(socket)) {
    return;
  }

  // 检查用户输入的数据
  if (!core.verifyNickname(data.nick)) {
    // 这是客户端生成的数据，不是用户输入的数据
    // 就不用告诉用户错在哪了
    core.replyMalformedCommand(socket);
    return;
  }

  // 不能对自己发出邀请
  if (data.nick == socket.nick) {
    core.replyWarn('INVITE_SELF', '您不能对自己发出邀请。', socket);
    return;
  }

  // 如果没带 data.channel 就生成一个随机聊天室名
  if (typeof data.channel != 'string') {
    data.channel = 'Pri_' + randomChannelSuffix();
  }

  // 检查聊天室名是否合法
  if (!core.verifyChannel(data.channel)) {
    core.replyWarn('CHANNEL_NAME_INVALID', '聊天室名称应当仅由汉字、字母和数字组成，并不超过 20 个字符。', socket);
    return;
  }

  // 查找目标用户
  let [targetSocket] = core.findSocket({ channel: socket.channel, nick: data.nick });

  // 如果目标用户不存在
  if (!targetSocket) {
    core.replyWarn('USER_NOT_FOUND', '在这个聊天室找不到您指定的用户。', socket);
    return;
  }

  // 发送邀请
  // 前端按 code:INVITE 处理邀请：邀请人读顶层 from（回退 nick），
  // 频道读 extraData.channel；extraData.from 与顶层 from 同步给出，
  // 旧的 extraData.nick（发送者）保留不删，兼容已按它取值的客户端。
  core.replyInfo('INVITE', socket.nick + ' 邀请您加入 ?' + data.channel + ' 聊天室。', targetSocket,
    { from: socket.nick, nick: socket.nick, target: data.nick, channel: data.channel },
    { from: socket.nick, type: 'invite' });
  core.replyInfo('INVITE_SENT', '您邀请了 ' + data.nick + ' 加入 ?' + data.channel + ' 聊天室。', socket,
    { from: socket.nick, target: data.nick, channel: data.channel },
    { from: socket.nick });

  // 记录 stats
  core.increaseState('invites-sent');

  // 写入存档
  core.archive('INV', socket, data.nick + ' ' + data.channel);
}

export const name = 'invite';
export const requiredLevel = 1;
export const requiredData = ['nick'];
export const moduleType = 'ws-command';
