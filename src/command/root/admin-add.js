// 站长添加管理员

// 系统保留 trip，禁止写入成员/管理员名单
const RESERVED_TRIPS = ['/ROOT/', '/Time/', 'BODCST'];

// 保存配置；兼容 saveConfig 抛错或返回 false 两种失败方式（返回 undefined 视为成功）
function trySaveConfig(core) {
  try {
    return core.saveConfig() !== false;
  } catch (error) {
    return false;
  }
}

export async function run(hazel, core, hold, socket, data) {
  // 验证输入的 trip
  if (!core.verifyTrip(data.trip)) {
    core.replyWarn('INVALID_TRIP', '请检查您输入的识别码。', socket);
    return;
  }

  // 保留 trip 禁止添加
  if (RESERVED_TRIPS.includes(data.trip)) {
    core.replyWarn('PERMISSION_DENIED', '越权操作：该识别码为系统保留。', socket);
    return;
  }

  // 检查识别码是否已经是管理员（去重，不重复添加）
  if (core.config.adminList.includes(data.trip)) {
    core.replyWarn('INVALID_TRIP', '请检查您输入的识别码。', socket);
    return;
  }

  // 添加管理员：若目标已是成员，先删全部成员记录再继续添加，一次到位；
  // 先留快照，保存失败时回滚
  let previousMemberList = [...core.config.memberList];
  let previousAdminList = [...core.config.adminList];
  core.config.memberList = core.config.memberList.filter((trip) => trip !== data.trip);
  core.config.adminList.push(data.trip);

  // 保存配置，失败则回滚内存变更且不广播成功
  if (!trySaveConfig(core)) {
    core.config.memberList = previousMemberList;
    core.config.adminList = previousAdminList;
    core.replyWarn('CONFIG_SAVE_FAILED', '配置保存失败，操作已回滚。', socket);
    return;
  }

  // 查找管理员的 socket，如果存在则更新权限；
  // 跳过权限不低于自己的 socket（如已提升为 root 的连接），不做降级
  core.findSocketTiny('trip', data.trip).forEach((matchSocket) => {
    if (matchSocket.level >= socket.level || matchSocket.level >= core.config.level.admin) {
      return;
    }
    matchSocket.permission = 'ADMIN';
    matchSocket.level = core.config.level.admin;

    // 向该管理员发送消息
    core.replyInfo('PERMISSION_UPDATE', '您的权限已更新。', matchSocket,
      { level: matchSocket.level, utype: matchSocket.permission });
  });

  // 向全部成员广播消息
  core.broadcast({
    cmd: 'info',
    code: 'ADMIN_ADD',
    text: '已添加新管理员：' + data.trip,
    extraData: { trip: data.trip },
  }, core.findSocketByLevel(core.config.level.member));

  // 写入存档
  core.archive('ADA', socket, data.trip);
}

// 用户使用 /addadmin xxxxxx 添加管理员
export async function execByChat(hazel, core, hold, socket, line) {
  let trip = line.slice(9).trim();

  // 验证输入的 trip
  if (!core.verifyTrip(trip)) {
    core.replyMalformedCommand(socket);
    return;
  }

  // 运行命令
  await run(hazel, core, hold, socket, { trip });
}

export const name = 'addadmin';
export const requiredLevel = 10;
export const requiredData = ['trip'];
export const moduleType = 'ws-command';
