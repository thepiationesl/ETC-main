// 会话权限校准：配置热重载（app-config watcher 赋值后）与代码 reload
// 成功后调用 core.recalibrateSessions(reason)，把已 join 会话的身份
// 与当前配置重新对齐，而不是让旧权限一直挂到断开为止。
//
// 接口约定（包 C 在 app-config.js watcher 赋值后调用，reload.js 在
// reloadModules 返回 true 后调用）：
//   core.recalibrateSessions?.('config-reload' | 'reload' | ...)
// 本函数必须存在、幂等、永不抛错：重复调用不重复通知、不重复踢人；
// 返回汇总 { checked, expired, updated, demotedRoot } 供调用方/测试断言。
//
// 校准规则：
//   1. 盐指纹不符 → warn SESSION_EXPIRED + terminate。指纹在 join 时
//      记为 socket.__etcSaltFingerprint = sha256(salts.trip+'\0'+salts.auth)
//      的 hex；盐轮换意味着旧 trip/key 派生全部作废，会话必须重新 join。
//   2. ROOT 会话的口令指纹不符 → 降权：恢复 elevate 前的 trip
//      （socket.tripBeforeElevate），再按名单重算。指纹在 elevate 时记为
//      socket.__etcRootFingerprint = sha256(rootPasscode) 的 hex。
//   3. 其余会话按 admin > bot > member 名单重算 permission/level；
//      变化时发 info PERMISSION_UPDATE（extraData 带 level/utype）+ archive。
//
// 兼容旧会话：本功能上线前已 join/elevate 的 socket 没有指纹字段。
// 首次校准时给它们补记当前指纹（adopt），而不是在一次例行 reload 时
// 把全站在线用户踢下线；此后盐/口令再轮换就能正常命中。代价是：
// 若首次校准恰好发生在盐轮换之后，这批旧会话会被误认为新盐会话——
// 这是一次性、有界的兼容窗口，之后所有新 join 都带指纹。
import { createHash } from 'crypto';

// 与 join.js / elevate.js 中的同名计算保持一致（init 与 src 分别被
// module-loader 复制到临时目录加载，无法跨目录 import，只能各写一份）。
function sha256Hex(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function saltFingerprint(config) {
  const salts = (config && config.salts) || {};
  if (typeof salts.trip !== 'string' || typeof salts.auth !== 'string') {
    return null;
  }
  return sha256Hex(salts.trip + '\0' + salts.auth);
}

function rootFingerprint(config) {
  if (!config || typeof config.rootPasscode !== 'string' || config.rootPasscode === '') {
    return null;
  }
  return sha256Hex(config.rootPasscode);
}

const LEVEL_FALLBACKS = { root: 10, admin: 4, bot: 3, member: 2, user: 1 };

function levelOf(config, name) {
  const level = config && config.level;
  return (level && Number.isFinite(level[name])) ? level[name] : LEVEL_FALLBACKS[name];
}

function listIncludes(list, trip) {
  return Array.isArray(list) && list.includes(trip);
}

// 按当前名单重算一个 trip 的 permission/level（admin > bot > member）。
function permissionForTrip(config, trip) {
  if (typeof trip === 'string') {
    if (listIncludes(config.adminList, trip)) {
      return { permission: 'ADMIN', level: levelOf(config, 'admin') };
    }
    if (listIncludes(config.botList, trip)) {
      return { permission: 'BOT', level: levelOf(config, 'bot') };
    }
    if (listIncludes(config.memberList, trip)) {
      return { permission: 'MEMBER', level: levelOf(config, 'member') };
    }
  }
  return { permission: 'USER', level: levelOf(config, 'user') };
}

export async function run(hazel, core, hold) {
  function warn(socket, code, text) {
    try {
      if (typeof core.replyWarn === 'function') {
        core.replyWarn(code, text, socket);
      } else if (socket && typeof socket.send === 'function') {
        socket.send(JSON.stringify({ cmd: 'warn', code, text, time: Date.now() }));
      }
    } catch (ignored) {
      // 通知失败不影响校准本身（该踢的还是要踢）。
    }
  }

  function info(socket, code, text, extraData) {
    try {
      if (typeof core.replyInfo === 'function') {
        core.replyInfo(code, text, socket, extraData);
      }
    } catch (ignored) {
      // 同上，通知失败不回滚已生效的权限变更。
    }
  }

  function archive(socket, text) {
    try {
      if (typeof core.archive === 'function') {
        core.archive('SES', socket, text);
      }
    } catch (ignored) {
      // 存档失败不影响校准。
    }
  }

  // reason 仅用于存档标注来源（如 'reload' / 'config-reload'）。
  core.recalibrateSessions = function (reason) {
    const summary = { checked: 0, expired: 0, updated: 0, demotedRoot: 0 };
    const reasonText = (typeof reason === 'string' && reason !== '') ? reason : 'manual';

    try {
      const clients = hold && hold.wsServer && hold.wsServer.clients;
      if (!clients || typeof clients.forEach !== 'function') {
        return summary;
      }
      const config = (core.config && typeof core.config === 'object') ? core.config : {};
      const currentSaltFingerprint = saltFingerprint(config);
      const currentRootFingerprint = rootFingerprint(config);

      // 先快照再遍历：terminate 会在 close 处理里改动 clients 集合。
      const sockets = [];
      clients.forEach((socket) => sockets.push(socket));

      for (const socket of sockets) {
        try {
          // 只校准已 join 者；已标记过期的不重复处理（幂等）。
          if (!socket || typeof socket.channel !== 'string') { continue; }
          if (socket.__etcSessionExpired) { continue; }
          summary.checked += 1;

          // 1) 盐指纹：不符说明 trip/key 是在旧盐下派生的，整会话作废。
          if (typeof socket.__etcSaltFingerprint === 'string') {
            if (currentSaltFingerprint === null ||
                socket.__etcSaltFingerprint !== currentSaltFingerprint) {
              socket.__etcSessionExpired = true;
              summary.expired += 1;
              archive(socket, 'session-expired reason=' + reasonText);
              warn(socket, 'SESSION_EXPIRED', '服务器身份配置已变更，您的登录状态已失效，请重新加入聊天室。');
              try { socket.terminate(); } catch (ignored) { /* 已断开则忽略 */ }
              continue;
            }
          } else if (currentSaltFingerprint !== null) {
            // 旧会话补记指纹（见文件头兼容说明）。
            socket.__etcSaltFingerprint = currentSaltFingerprint;
          }

          // 2) ROOT 会话：口令指纹不符则降权，恢复 elevate 前的 trip 后
          //    落入下面的名单重算；指纹相符则保持 ROOT（仅同步 level）。
          const isRoot = socket.permission === 'ROOT' || socket.trip === '/ROOT/';
          if (isRoot) {
            if (typeof socket.__etcRootFingerprint === 'string') {
              if (currentRootFingerprint === null ||
                  socket.__etcRootFingerprint !== currentRootFingerprint) {
                socket.trip = (typeof socket.tripBeforeElevate === 'string')
                  ? socket.tripBeforeElevate
                  : null;
                delete socket.__etcRootFingerprint;
                delete socket.tripBeforeElevate;
                summary.demotedRoot += 1;
                // 不 continue：继续走名单重算，权限变化会统一通知+存档。
              } else {
                const rootLevel = levelOf(config, 'root');
                if (socket.permission !== 'ROOT' || socket.level !== rootLevel) {
                  const before = socket.permission + '/' + socket.level;
                  socket.permission = 'ROOT';
                  socket.level = rootLevel;
                  summary.updated += 1;
                  archive(socket, 'recalibrate reason=' + reasonText + ' ' + before +
                    ' -> ROOT/' + rootLevel);
                  info(socket, 'PERMISSION_UPDATE', '您的权限已更新。',
                    { level: socket.level, utype: socket.permission });
                }
                continue;
              }
            } else {
              // 旧 ROOT 会话补记指纹；elevate 前的 trip 已不可考，记 null，
              // 将来口令轮换降权时恢复为无 trip 的普通用户。
              if (currentRootFingerprint !== null) {
                socket.__etcRootFingerprint = currentRootFingerprint;
              }
              if (typeof socket.tripBeforeElevate !== 'string') {
                socket.tripBeforeElevate = null;
              }
              const rootLevel = levelOf(config, 'root');
              if (socket.permission !== 'ROOT' || socket.level !== rootLevel) {
                const before = socket.permission + '/' + socket.level;
                socket.permission = 'ROOT';
                socket.level = rootLevel;
                summary.updated += 1;
                archive(socket, 'recalibrate reason=' + reasonText + ' ' + before +
                  ' -> ROOT/' + rootLevel);
                info(socket, 'PERMISSION_UPDATE', '您的权限已更新。',
                  { level: socket.level, utype: socket.permission });
              }
              continue;
            }
          }

          // 3) 按名单重算 permission/level，变化才通知+存档（幂等）。
          const next = permissionForTrip(config, socket.trip);
          if (socket.permission !== next.permission || socket.level !== next.level) {
            const before = socket.permission + '/' + socket.level;
            socket.permission = next.permission;
            socket.level = next.level;
            summary.updated += 1;
            archive(socket, 'recalibrate reason=' + reasonText + ' ' + before +
              ' -> ' + next.permission + '/' + next.level);
            info(socket, 'PERMISSION_UPDATE', '您的权限已更新。',
              { level: socket.level, utype: socket.permission });
          }
        } catch (error) {
          // 单个 socket 校准失败不拖垮其余会话。
          try {
            hazel.emit('error', error, socket);
          } catch (ignored) {
            console.error(error);
          }
        }
      }
    } catch (error) {
      try {
        hazel.emit('error', error);
      } catch (ignored) {
        console.error(error);
      }
    }
    return summary;
  };
}

// 排在 app-config(1) / logger(2) / ws-reply(16) / server(32) 之后：
// 校准时要用 core.config、core.archive、core.replyWarn/replyInfo。
export const priority = 40;
