// 返回房间以及房间内的用户列表

// 输出长度上限（字符），超出部分截断并注明
const MAX_ROOMLIST_LENGTH = 8000;

export async function run(hazel, core, hold, socket, data) {
  let result = '';
  let truncated = false;

  // 遍历 hold.channel
  for (let [channelName, { socketList }] of hold.channel) {
    // 添加一行结果
    result += `?${channelName}: `;

    for (let userSocket of socketList) {
      // 遍历房间内的用户
      if (typeof userSocket.trip == 'string') {
        // 如果用户有 trip，添加 trip
        result += `[${userSocket.trip}]${userSocket.nick} `;
      } else {
        // 如果用户没有 trip，只添加用户名
        result += `${userSocket.nick} `;
      }

      // 超过上限就停止拼接，避免生成超长字符串
      if (result.length > MAX_ROOMLIST_LENGTH) {
        truncated = true;
        break;
      }
    }

    // 添加换行符
    result += '\n';

    if (truncated || result.length > MAX_ROOMLIST_LENGTH) {
      truncated = true;
      break;
    }
  }

  // 截断到上限以内并注明（注明文字也计入上限）
  if (truncated || result.length > MAX_ROOMLIST_LENGTH) {
    let note = '\n…（列表过长，已截断）';
    result = result.slice(0, MAX_ROOMLIST_LENGTH - note.length) + note;
  }

  // 回复结果
  core.replyInfo('ROOMLIST', result, socket);
}

// 通过 /roomlist 命令返回房间以及房间内的用户列表。
// 无参命令：斜杠形式必须与 '/roomlist' 严格相等，
// 带任何多余字符（含尾随空格）都拒绝，防误触/误解析。
export async function execByChat(hazel, core, hold, socket, line) {
  if (line !== '/roomlist') {
    core.replyMalformedCommand(socket);
    return;
  }
  await run(hazel, core, hold, socket);
}

export const name = 'roomlist';
export const requiredLevel = 4;
export const requiredData = [];
export const moduleType = 'ws-command';
