// 用于处理用户加入房间的请求
import { createHash, createHmac, timingSafeEqual } from 'crypto';

// 身份派生（HMAC-SHA256，输入统一 utf8）：
//   trip = HMAC(key=salts.trip, msg=password) 标准 base64 前 6 字符
//          （字符集与 verifyTrip 的 [a-zA-Z0-9+/]{6} 自洽）
//   key  = HMAC(key=salts.auth, msg=trip) 标准 base64 前 32 字符
// 兼容性影响：旧算法（sha256 拼接、且 auth 侧误用 base64 输入编码）派生的
// trip/key 一次性失效；用户需用原密码重新加入以获取新 trip/key，
// 配置 adminList/memberList 中的旧 trip 也需同步换成新 trip。
const RESERVED_TRIPS = new Set(['/ROOT/', '/Time/', 'BODCST']);

function deriveTrip(core, password) {
  return createHmac('sha256', core.config.salts.trip)
    .update(password, 'utf8')
    .digest('base64')
    .slice(0, 6);
}

function deriveKey(core, trip) {
  return createHmac('sha256', core.config.salts.auth)
    .update(trip, 'utf8')
    .digest('base64')
    .slice(0, 32);
}

function isReservedTrip(core, trip) {
  if (typeof core.isReservedTrip == 'function') {
    return core.isReservedTrip(trip);
  }
  return RESERVED_TRIPS.has(trip);
}

function listIncludes(list, trip) {
  return Array.isArray(list) && list.includes(trip);
}

// 盐指纹：join 时记到 socket 上，配置热重载/reload 后由
// core.recalibrateSessions（init/ws/session-recalibrate.js）比对，
// 盐轮换则旧会话 SESSION_EXPIRED。算法 sha256(salts.trip+'\0'+salts.auth)
// hex，须与校准侧保持一致。
function saltFingerprint(core) {
  const salts = (core.config && core.config.salts) || {};
  if (typeof salts.trip !== 'string' || typeof salts.auth !== 'string') {
    return null;
  }
  return createHash('sha256').update(salts.trip + '\0' + salts.auth, 'utf8').digest('hex');
}

// clientName 净化：剥除 []()（防 markdown 链接伪装，如
// [十字街网页版](https://crosst.chat/)）与控制/双向/零宽字符
// （防换行伪造、终端转义与双向文本欺骗）。净化后才做官方关键字
// 检查与展示，'十[字]街' 这类拼接也躲不过关键字检查。
function sanitizeClientName(name) {
  return name.replace(/[\[\]()\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '');
}

export async function run(hazel, core, hold, socket, data) {
  // 频率限制器计数
  core.checkAddress(socket.remoteAddress, 6);

  // 如果用户已经加入了聊天室，警告但不断开：
  // 重复 join 多为客户端重发，断开会把正在聊天的自己踢下线。
  if (typeof socket.channel == 'string') {
    core.replyWarn('ALREADY_JOINED', '您已经加入了聊天室，无需重复加入。', socket);
    return;
  }

  // 如果用户提供了 key，则必须提供 trip，反之亦然
  if ((typeof data.trip == 'string') ^ (typeof data.key == 'string')) {
    core.replyWarn('TRIP_KEY_INCOMPLETE', '使用 trip 登录时必须同时提供 trip 和 key。', socket);
    socket.close();
    return;
  }

  // 检查聊天室名称是否合法
  if (!core.verifyChannel(data.channel)) {
    core.replyWarn('CHANNEL_NAME_INVALID', '聊天室名称应当仅由汉字、字母和数字组成，并不超过 20 个字符。', socket);
    socket.close();
    return;
  }

  // 检查 CIDR
  if (!socket.isAllowedIP) {
    if (hold.checkCIDRchannelList.has(data.channel)) {
      if (hold.checkCIDRchannelList.get(data.channel)) {
        core.replyWarn('IP_NOT_ALLOWED', '## 訪問被拒絕\n\n非常抱歉，基於您的IP地址，您現在暫時不允許加入這個頻道。 您現在可以嘗試：\n\n一、ETO-Chat 禁止某區域的使用通常是暫時性的，稍後再來這個聊天室。\n\n二、聯繫管理員詢問可能的解封時間或將您暫時加入白名單的方法。\n\n現時 ETO-Chat 對IP的檢查和處理方法還不成熟，感謝您的耐心和支持。\n\n-----\n\n## Access Denied\n\nBased on your IP address, it is not allowed to join this channel right now. Please try again later.', socket);
        socket.close();
        return;
      }
    } else {
      if (hold.checkCIDRglobal) {
        core.replyWarn('IP_NOT_ALLOWED', '## 訪問被拒絕\n\n非常抱歉，基於您的IP地址，您現在暫時不允許加入這個頻道。 您現在可以嘗試：\n\n一、ETO-Chat 禁止某區域的使用通常是暫時性的，稍後再來這個聊天室。\n\n二、聯繫管理員詢問可能的解封時間或將您暫時加入白名單的方法。\n\n現時 ETO-Chat 對IP的檢查和處理方法還不成熟，感謝您的耐心和支持。\n\n-----\n\n## Access Denied\n\nBased on your IP address, it is not allowed to join this channel right now. Please try again later.', socket);
        socket.close();
        return;
      }
    }
  }

  // 用户信息模板
  const userInfo = {
    nick: '',
    permission: 'USER',
    trip: null,
    level: core.config.level.user,
    isInvisible: false,
    // 昵称颜色（借鉴 hack.chat 的 Your Color）：join 可选 color，
    // 只接受 #rrggbb 并规范化为小写；缺失/非法一律忽略为 null，
    // 绝不把未校验的值下发给前端拼 CSS（防 CSS 注入）。
    color: (typeof core.normalizeColor == 'function')
      ? core.normalizeColor(data.color)
      : null
  };

  // 如果用户提供了 key 和 trip，则使用 key 验证已有的用户信息
  if (typeof data.trip == 'string') {
    // 保留字 trip 直接拒绝，防止冒充系统消息
    if (isReservedTrip(core, data.trip)) {
      core.replyWarn('TRIP_RESERVED', '该 trip 为系统保留标识，不能用于登录。', socket);
      socket.close();
      return;
    }

    // 验证 nick、key 和 trip
    if (!(() => {
      // 以下是一个 if 语句里的 IIFE
      // 先检查昵称和 trip 是否合规
      if (!core.verifyNickname(data.nick)) { return false; }
      if (!core.verifyTrip(data.trip)) { return false; }

      // 检查 key 是否合规
      if (!/^[a-zA-Z0-9+/]{32}$/.test(data.key)) { return false; }

      // 检查 key（恒定时间比较）
      const expected = Buffer.from(deriveKey(core, data.trip), 'utf8');
      const provided = Buffer.from(data.key, 'utf8');
      return expected.length === provided.length && timingSafeEqual(expected, provided);
    })()) {
      // 如果验证失败，则返回错误信息
      core.reply({
        cmd: 'infoInvalid',
      }, socket);
      socket.close();
      return;
    }

    // 没问题的话，保存用户信息
    userInfo.nick = data.nick;
    userInfo.trip = data.trip;
  } else {
    // 如果用户提供了密码，则使用密码生成 trip
    // 先检查昵称
    if (!core.verifyNickname(data.nick)) {
      core.replyWarn('NICKNAME_INVALID', '昵称应当仅由汉字、字母、数字和不超过 3 个的特殊字符（_-+.:;）组成，而且不能太长。', socket);
      socket.close();
      return;
    }

    // 使用昵称生成用户信息
    userInfo.nick = data.nick;

    // 如果用户提供了密码，则使用密码生成 trip
    if (typeof data.password == 'string') {
      // 空密码或过短密码不予注册 trip（空密码等于公开身份）；
      // 过长密码同样拒绝，避免超长输入进 HMAC 做无谓计算。
      if (data.password.length < 8) {
        core.replyWarn('PASSWORD_TOO_SHORT', '密码至少需要 8 个字符；如果不想使用 trip，请不要填写密码。', socket);
        socket.close();
        return;
      }
      if (data.password.length > 256) {
        core.replyWarn('PASSWORD_TOO_LONG', '密码不能超过 256 个字符。', socket);
        socket.close();
        return;
      }
      userInfo.trip = deriveTrip(core, data.password);
      // 生成的 trip 若撞上系统保留字，提示换密码
      if (isReservedTrip(core, userInfo.trip)) {
        core.replyWarn('TRIP_RESERVED', '该密码生成的 trip 为系统保留标识，请换一个密码再试。', socket);
        socket.close();
        return;
      }
    }
  }

  // 判断用户是否为管理员 / 机器人 / 成员（优先级 admin > bot > member，
  // 与 session-recalibrate 的重算口径一致）
  if (typeof userInfo.trip == 'string') {
    if (listIncludes(core.config.adminList, userInfo.trip)) {
      userInfo.permission = 'ADMIN';
      userInfo.level = core.config.level.admin;
    } else if (listIncludes(core.config.botList, userInfo.trip)) {
      userInfo.permission = 'BOT';
      userInfo.level = core.config.level.bot;
    } else if (listIncludes(core.config.memberList, userInfo.trip)) {
      userInfo.permission = 'MEMBER';
      userInfo.level = core.config.level.member;
    }
  }

  // trip 封禁名单：hold.bannedTrips 由 boot.js 初始化为 Set（包 C），
  // 这里防御性判断存在性——名单未就绪时不误伤正常 join。
  // 身份判定后、进房前检查，命中直接拒绝并断开。
  if (typeof userInfo.trip == 'string' && hold.bannedTrips &&
      ((typeof hold.bannedTrips.has == 'function' && hold.bannedTrips.has(userInfo.trip)) ||
       (Array.isArray(hold.bannedTrips) && hold.bannedTrips.includes(userInfo.trip)))) {
    core.archive('BAN', null, socket.remoteAddress + ' banned-trip [' + userInfo.trip + ']' + userInfo.nick + ' ' + data.channel);
    core.replyWarn('BANNED', '您已经被全域封禁，如果您对此有任何疑问，请联系管理员。', socket);
    socket.close();
    return;
  }

  // 验证客户端名称的相关内容。没有免 key 豁免：任何含官方关键字的
  // 名称（含曾经的 '[十字街网页版](https://crosst.chat/)' 精确字符串）
  // 都必须带合法 clientKey，否则 cName 保持 'null'。
  // clientKey 派生已迁 HMAC-SHA256（key=salts.client, msg=净化后名称，
  // 标准 base64 前 32 字符），旧 sha256(名称+盐) 派生的 clientKey 失效，
  // 官方客户端需按新算法重新签发。
  let cName = 'null';
  if (typeof data.clientName == 'string' && data.clientName.length <= 64) {
    const sanitizedClientName = sanitizeClientName(data.clientName);
    if (sanitizedClientName.length > 0 && (() => {
      // 如果客户端名称中含有暗示为官方客户端的关键字，则需要验证 key
      let forbiddenName = ['十字街', '官方'];
      for (let item of forbiddenName) {
        if (sanitizedClientName.indexOf(item) !== -1) {
          // 如果 key 不合规，返回 false
          if (typeof data.clientKey != 'string' ||
              !/^[a-zA-Z0-9+/]{32}$/.test(data.clientKey)) { return false; }
          // 验证 key（恒定时间比较）
          const expected = Buffer.from(
            createHmac('sha256', core.config.salts.client)
              .update(sanitizedClientName, 'utf8')
              .digest('base64')
              .slice(0, 32),
            'utf8');
          const provided = Buffer.from(data.clientKey, 'utf8');
          return expected.length === provided.length && timingSafeEqual(expected, provided);
        }
      }
      // 如果客户端名称中没有暗示为官方客户端的关键字，则不需要验证 key
      return true;
    })()) {
      cName = sanitizedClientName;
    }
  }

  // 先只查已有房间做锁定/重名检查，全部校验通过后才创建新房间，
  // 避免校验失败时泄漏空房间对象。
  const existingChannel = hold.channel.get(data.channel);

  // 检查聊天室是否被锁定
  if ((existingChannel && existingChannel.isLocked) || hold.lockAllChannels) {
    // 如果用户是成员，则允许进入
    if (userInfo.level < core.config.level.member) {
      core.replyWarn('CHANNEL_LOCKED', '## 非常抱歉，该聊天室已锁定，即暂时禁止非成员进入。\n**可能的原因：**\n\\* 为提供更好的服务体验，ETO-Chat 的 ?公共聊天室 一般会在深夜（北京时间）锁定。\n\\* 这个聊天室出现了大量且难以控制的违规行为，暂时锁定以维持秩序。\n**您可以尝试：**\n\\* 如果您是成员，请使用您的密码重新加入这个聊天室。\n\\* 暂时使用 ETO-Chat 的其它聊天室。\n\\* 一段时间后再来尝试加入本聊天室。', socket);
      socket.close();
      return;
    }
  }

  // 生成用户列表
  let channelNicks = [];
  let channelUsers = [];
  if (existingChannel) {
    existingChannel.socketList.forEach((item) => {
      if(!item.isInvisible) {
        channelNicks.push(item.nick);
        channelUsers.push({
          nick: item.nick,
          trip: item.trip || ' ',
          level: item.level,
          utype: item.permission,
          color: item.color || null
        });
      }
    });
  }

  // 检查用户昵称是否和其他用户重复
  let nickDuplicate = false;
  channelNicks.forEach((item) => {
    if (item.toLowerCase() === data.nick.toLowerCase()) {
      nickDuplicate = true;
    }
  });
  if (nickDuplicate) {
    core.replyWarn('NICKNAME_DUPLICATE', '已经有人在这个聊天室使用这个昵称，请换一个昵称再试。', socket);
    socket.close();
    return;
  }

  // 全部校验通过，此时才创建新房间。房间数有显式上限
  // （mainConfig.maxChannels，缺失/非法时 1000），防止批量建房
  // 把 hold.channel 撑爆；建新房额外计频率分，抬高刷房成本。
  if (!existingChannel) {
    const mainConfig = hazel.mainConfig || {};
    const maxChannels = (Number.isFinite(mainConfig.maxChannels) && mainConfig.maxChannels >= 1)
      ? Math.floor(mainConfig.maxChannels)
      : 1000;
    if (hold.channel.size >= maxChannels) {
      core.replyWarn('CHANNEL_LIMIT', '聊天室数量已达上限，暂时无法创建新的聊天室，请加入已有聊天室或稍后再试。', socket);
      socket.close();
      return;
    }
    core.checkAddress(socket.remoteAddress, 10);
    hold.channel.set(data.channel, {
      isLocked: false,
      lastActive: Date.now(),
      socketList: new Set(),
    });
  }
  const channel = hold.channel.get(data.channel);

  // 返回用户列表等信息；只要有 trip（密码登录或 trip+key 登录）
  // 都回 trip/key，方便客户端保存/刷新凭据。
  // 顶层 nick/channel/level/utype 是加入者自身信息（前端由此派生
  // admin/member 身份）；users 是含自身在内的全房结构化列表
  // （每人 nick/trip/level/utype/color，color 为小写 #rrggbb 或 null；
  // 顶层 color 是加入者自身颜色）。旧字段 nicks 保持原义不变：
  // 只含加入前已在房内的人、不含自身，老客户端照旧可用。
  const onlineSet = {
    cmd: 'onlineSet',
    nicks: channelNicks,
    users: [...channelUsers, {
      nick: userInfo.nick,
      trip: userInfo.trip || ' ',
      level: userInfo.level,
      utype: userInfo.permission,
      color: userInfo.color
    }],
    nick: userInfo.nick,
    color: userInfo.color,
    channel: data.channel,
    level: userInfo.level,
    utype: userInfo.permission,
    ver: core.config.version
  };
  if (typeof userInfo.trip == 'string') {
    onlineSet.trip = userInfo.trip;
    onlineSet.key = deriveKey(core, userInfo.trip);
  }
  core.reply(onlineSet, socket);

  // 广播用户上线信息
  if (!userInfo.isInvisible) {
    core.broadcast({
      cmd: 'onlineAdd',
      nick: userInfo.nick,
      trip: userInfo.trip || ' ',
      utype: userInfo.permission,
      level: userInfo.level,
      color: userInfo.color,
      client: cName,
      channel: data.channel
    }, channel.socketList);
  }

  // 保存用户信息
  socket.nick = userInfo.nick;
  socket.trip = userInfo.trip;
  socket.permission = userInfo.permission;
  socket.level = userInfo.level;
  socket.channel = data.channel;
  socket.isInvisible = userInfo.isInvisible;
  socket.color = userInfo.color;
  // 记盐指纹供会话校准比对；清掉任何残留的 root/过期标记，
  // 新 join 的会话身份只由本次判定决定。
  socket.__etcSaltFingerprint = saltFingerprint(core);
  delete socket.__etcRootFingerprint;
  delete socket.tripBeforeElevate;
  delete socket.__etcSessionExpired;

  // 将 socket 对象添加到聊天室的 socketList 中
  channel.socketList.add(socket);

  // 记录 stats
  core.increaseState('users-joined');

  // 写入存档
  if (userInfo.trip != null) {
    core.archive('JON', null, socket.remoteAddress + ' (' + userInfo.permission + ')[' + userInfo.trip + ']' + userInfo.nick + ' ' + data.channel);
  } else {
    core.archive('JON', null, socket.remoteAddress + ' (' + userInfo.permission + ')' + userInfo.nick + ' ' + data.channel);
  }
}

export const name = 'join';
export const requiredLevel = 0;
export const requiredData = ['channel', 'nick'];
export const moduleType = 'ws-command';
