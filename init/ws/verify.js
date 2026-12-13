// 验证昵称、聊天室名、trip 等
export async function run(hazel, core, hold) {
  // 昵称目前的判断标准如下：
  // 昵称可以包含数字、字母、汉字和 _-+.:; 这些特殊字符
  // 总计不能超过 16 个字符
  // 汉字占 1.3 个字符
  // 一个昵称中最多只能有 3 个特殊字符
  core.verifyNickname = function (nick) {
    if (typeof nick != 'string') { return false; }
    let charCount = nick.length;

    // 使用正则表达式匹配汉字，汉字占 1.3 个字符
    charCount += (nick.match(/[\u4e00-\u9fa5]/g) || []).length * 0.3;

    // 使用正则表达式匹配特殊字符，一个昵称中最多只能有 3 个特殊字符
    if ((nick.match(/[-_+.:;]/g) || []).length > 3) { return false; }

    return /^[a-zA-Z0-9\u4e00-\u9fa5_\-+.:;]{1,16}$/.test(nick) && charCount <= 16;
  }

  // 判断聊天室名是否合法
  core.verifyChannel = function (channel) {
    if (typeof channel != 'string') { return false; }
    return /^[a-zA-Z0-9\u4e00-\u9fa5_\-]{1,20}$/.test(channel);
  }

  // 判断 trip 格式是否合法（仅格式；保留字由 isReservedTrip 单独判断，
  // join 时拒绝，避免冒充系统消息 /ROOT/、/Time/、BODCST）
  core.verifyTrip = function (trip) {
    if (typeof trip != 'string') { return false; }
    return /^[a-zA-Z0-9+/]{6}$/.test(trip);
  }

  // 判断昵称颜色是否合法：只接受 #rrggbb（借鉴 hack.chat 的 Your Color）。
  // 严格锚定全串，任何 CSS 注入载荷（分号、花括号、url()、表达式等）
  // 都不可能通过；前端可直接把通过校验的值用作 CSS color。
  core.verifyColor = function (color) {
    if (typeof color != 'string') { return false; }
    return /^#[0-9a-fA-F]{6}$/.test(color);
  }

  // 规范化昵称颜色：合法时返回小写 #rrggbb，否则返回 null（调用方忽略）。
  core.normalizeColor = function (color) {
    return core.verifyColor(color) ? color.toLowerCase() : null;
  }

  // 判断 trip 是否为系统保留字
  core.isReservedTrip = function (trip) {
    return trip === '/ROOT/' || trip === '/Time/' || trip === 'BODCST';
  }
}

export const priority = 0;
