// 定时 ping 每个客户端，以保持连接；
// 两轮回收：上一轮 ping 后没回 pong（isAlive 仍为 false）的 socket 直接 terminate，
// 不再只 ping 不回收、让半开连接永久占着并发名额。
export async function run(hazel, core, hold) {
  if (!hold.wsServer || !hold.wsServer.clients) { return; }

  // 先快照再遍历，terminate 触发的 close 清理不会干扰本轮迭代
  const sockets = Array.from(hold.wsServer.clients);
  for (const socket of sockets) {
    try {
      if (!socket || socket.readyState !== 1 /* OPEN */) { continue; }

      if (socket.isAlive === false) {
        // 上一轮 ping 后一直没收到 pong，判定为死连接并回收
        try { socket.terminate(); } catch (ignored) { /* 忽略 */ }
        continue;
      }

      socket.isAlive = false;
      socket.ping((error) => {
        if (error) {
          try { socket.terminate(); } catch (ignored) { /* 忽略 */ }
        }
      });
    } catch (error) {
      // 单个 socket 的 ping 异常不中断整轮心跳
      try { socket.terminate(); } catch (ignored) { /* 忽略 */ }
    }
  }
}

export const name = 'heartbeat';
export const moduleType = 'system';
