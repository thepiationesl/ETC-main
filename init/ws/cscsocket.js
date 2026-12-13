// 修改 ws 包中原有的 WebSocket 对象以更好的支持十字街
import { WebSocket } from 'ws';

class CSCWebSocket extends WebSocket {
  constructor(...args) {
    super(...args);

    // 生成一个随机的 connectionID
    this.connectionID = Math.random().toString(36).slice(2, 10);
  }

  // 十字街在运行时使用的属性
  connectionID;
  remoteAddress;
  isAllowedIP = false;
  isDeniedIP = false;

  nick;
  trip;
  permission = 'GUEST';
  level = 0;
  channel;
  isInvisible = false;
  lastWhisperFrom;

  // 传输层运行时状态（heartbeat / 限流回复节流 / 断开清理幂等标记）
  isAlive = true;
  __etcLastRateLimitReplyAt = 0;
  __etcRemoved = false;
}

export async function run(hazel, core, hold) {
  function installSocketClass() {
    if (hold.wsServer && hold.wsServer.options) {
      hold.wsServer.options.WebSocket = CSCWebSocket;
    }
  }

  // 在服务器初始化完毕后，替换 ws 包中的 WebSocket 对象
  hazel.on('initialized', installSocketClass);

  // 服务器代码重载后，替换 ws 包中的 WebSocket 对象
  // 注意：hazel 发的事件名是 'reload-complete'（以前这里写的是
  // 'reloaded-complete'，永远不会触发，重载后新连接会退回原生 WebSocket）
  hazel.on('reload-complete', installSocketClass);
}

export const priority = 8;
