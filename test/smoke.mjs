// ETC-main 自包含冒烟测试
//
// 用法：npm test（或 node test/smoke.mjs），需先 npm install（依赖 ws）。
//
// 做法：在随机空闲端口上以子进程启动 `node main.js`，全部密钥经环境变量
// 注入随机值，应用配置与日志目录放在临时目录中；然后用 ws 客户端按协议
// 契约逐条验证 ping/join/chat/whisper/权限/禁言，以及公共频道列表
// （Pri_ 私房不列出）、首页公告、昵称颜色、/help 等行为。任何一条断言失败
// 都会打印上下文（服务器输出 + 客户端最近收到的消息）并以非零码退出。
// 结束时无论成败都会 kill 服务器并删除临时目录。

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const CHANNEL = 'smoketest';
const WAIT_TIMEOUT_MS = 5000;
const READY_TIMEOUT_MS = 10000;

const randHex = (bytes) => randomBytes(bytes).toString('hex');
const rootPasscode = 'smoke-' + randHex(16);
// 首页公告：故意超过 500 字符上限，验证下发时截断到 500
const smokeNotice = '公告：' + 'x'.repeat(600);
const expectedNotice = smokeNotice.slice(0, 500);

// ---------------------------------------------------------------- 工具函数

function assert(condition, message) {
  if (!condition) throw new Error('断言失败：' + message);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 下行消息的 time 应为毫秒时间戳（前端 new Date(args.time) 显示）：
// 必须是 number、量级在毫秒（>1e12，秒级会落到 1970 年）、且接近现在。
function assertFreshTime(msg, label) {
  assert(typeof msg.time === 'number',
    `${label} 应带数字 time，实际：${JSON.stringify(msg.time)}`);
  assert(msg.time > 1e12, `${label} 的 time 应为毫秒时间戳，实际：${msg.time}`);
  assert(Math.abs(Date.now() - msg.time) < 60000,
    `${label} 的 time 应接近当前时间，实际：${msg.time}，现在：${Date.now()}`);
}

// 探一个当前空闲的 TCP 端口
function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// ---------------------------------------------------------------- ws 客户端

// 带消息队列的测试客户端：waitFor(pred) 先扫已收到未消费的消息，
// 没有则挂起等待；命中的消息会被消费掉，避免后续用例误匹配旧消息。
class Client {
  constructor(name, url, options) {
    this.name = name;
    this.url = url;
    this.options = options;
    this.inbox = [];    // 已收到、未被 waitFor 消费的消息
    this.history = [];  // 全部收到过的消息（诊断用）
    this.waiters = [];  // { pred, resolve, reject, timer, desc }
    this.closed = false;
    this.closeWaiters = [];
  }

  connect() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${this.name} 连接超时`)), WAIT_TIMEOUT_MS);
      this.ws = new WebSocket(this.url, this.options);
      this.ws.once('open', () => { clearTimeout(timer); resolve(); });
      this.ws.once('error', (err) => { clearTimeout(timer); reject(err); });
      this.ws.on('message', (data) => this.onMessage(data));
      this.ws.on('close', () => {
        this.closed = true;
        for (const resolveClose of this.closeWaiters.splice(0)) resolveClose();
        for (const waiter of this.waiters.splice(0)) {
          clearTimeout(waiter.timer);
          waiter.reject(new Error(`${this.name} 连接已关闭，仍在等待：${waiter.desc}`));
        }
      });
    });
  }

  onMessage(data) {
    let msg;
    try {
      msg = JSON.parse(data.toString('utf8'));
    } catch {
      msg = { cmd: '__unparsable__', raw: data.toString('utf8') };
    }
    this.history.push(msg);
    const idx = this.waiters.findIndex((w) => w.pred(msg));
    if (idx >= 0) {
      const [waiter] = this.waiters.splice(idx, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(msg);
    } else {
      this.inbox.push(msg);
    }
  }

  send(payload) {
    this.ws.send(typeof payload === 'string' ? payload : JSON.stringify(payload));
  }

  waitFor(pred, desc, timeoutMs = WAIT_TIMEOUT_MS) {
    const idx = this.inbox.findIndex(pred);
    if (idx >= 0) {
      const [msg] = this.inbox.splice(idx, 1);
      return Promise.resolve(msg);
    }
    if (this.closed) {
      return Promise.reject(new Error(`${this.name} 连接已关闭，无法等待：${desc}`));
    }
    return new Promise((resolve, reject) => {
      const waiter = { pred, resolve, reject, desc };
      waiter.timer = setTimeout(() => {
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new Error(`${this.name} 等待超时（${timeoutMs}ms）：${desc}`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  // 等待 warn 且 code 匹配
  waitWarn(code) {
    return this.waitFor(
      (m) => m.cmd === 'warn' && m.code === code,
      `warn/${code}`,
    );
  }

  waitClose(timeoutMs = WAIT_TIMEOUT_MS) {
    if (this.closed) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`${this.name} 等待连接关闭超时（${timeoutMs}ms）`)),
        timeoutMs,
      );
      this.closeWaiters.push(() => { clearTimeout(timer); resolve(); });
    });
  }

  close() {
    try { this.ws?.terminate(); } catch { /* 已关闭则忽略 */ }
  }
}

// ---------------------------------------------------------------- 服务器

let server = null;        // 子进程
let serverOutput = '';    // stdout+stderr 汇总（诊断用，截断保留尾部）
let serverExit = null;    // { code, signal }，进程退出后填充
let tempDir = null;
const clients = [];

function makeClient(name, port, options) {
  const client = new Client(name, `ws://127.0.0.1:${port}`, options);
  clients.push(client);
  return client;
}

async function startServer(port) {
  tempDir = mkdtempSync(join(tmpdir(), 'etc-main-smoke-'));
  const logDir = join(tempDir, 'logs');
  mkdirSync(logDir, { recursive: true });
  const appConfigPath = join(tempDir, 'app-config.json');

  // 临时应用配置：密钥全部走环境变量，这里只放非密钥项；
  // rateLimiter.limit 调高，避免冒烟用例被限流误伤。
  writeFileSync(appConfigPath, JSON.stringify({
    version: '2.0.0-beta',
    level: { root: 10, admin: 4, bot: 3, member: 2, user: 1, guest: 0 },
    adminList: [],
    memberList: [],
    botList: [],
    dataMaximumLength: 32768,
    rateLimiter: { globalTimeRange: 10000, halfScoreTime: 30000, limit: 10000 },
    alertFrequency: 180,
    sitePolicy: {},
    logLevel: 2,
  }, null, 2));

  server = spawn(process.execPath, ['main.js'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      ROOT_PASSCODE: rootPasscode,
      TRIP_SALT: randHex(32),
      AUTH_SALT: randHex(32),
      CLIENT_SALT: randHex(32),
      BOT_SALT: randHex(32),
      LOG_DIR: logDir,
      ETC_APP_CONFIG: appConfigPath,
      ETC_NOTICE: smokeNotice,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const collect = (chunk) => {
    serverOutput = (serverOutput + chunk.toString('utf8')).slice(-16384);
  };
  server.stdout.on('data', collect);
  server.stderr.on('data', collect);
  server.on('exit', (code, signal) => { serverExit = { code, signal }; });

  // 轮询 TCP 直到端口可连；进程提前退出或超时则报错并带上服务器输出
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    if (serverExit) {
      throw new Error(
        `服务器进程提前退出（code=${serverExit.code}, signal=${serverExit.signal}）\n` +
        `--- 服务器输出 ---\n${serverOutput || '(无输出)'}`,
      );
    }
    const connectable = await new Promise((resolve) => {
      const sock = net.connect(port, '127.0.0.1');
      sock.once('connect', () => { sock.destroy(); resolve(true); });
      sock.once('error', () => resolve(false));
    });
    if (connectable) return;
    if (Date.now() >= deadline) {
      throw new Error(
        `等待服务器监听 127.0.0.1:${port} 超时（${READY_TIMEOUT_MS}ms）\n` +
        `--- 服务器输出 ---\n${serverOutput || '(无输出)'}`,
      );
    }
    await sleep(100);
  }
}

async function stopServer() {
  for (const client of clients) client.close();
  if (server && !serverExit) {
    server.kill('SIGTERM');
    const deadline = Date.now() + 3000;
    while (!serverExit && Date.now() < deadline) await sleep(50);
    if (!serverExit) server.kill('SIGKILL');
  }
  if (tempDir) {
    try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* 清理失败不掩盖测试结果 */ }
  }
}

function diagnostics() {
  const lines = [];
  lines.push(`服务器进程：${serverExit ? `已退出 code=${serverExit.code} signal=${serverExit.signal}` : '仍在运行'}`);
  lines.push('--- 服务器输出（尾部） ---');
  lines.push(serverOutput.trim() || '(无输出)');
  for (const client of clients) {
    lines.push(`--- ${client.name} 最近收到的消息 ---`);
    const recent = client.history.slice(-8);
    lines.push(recent.length ? recent.map((m) => JSON.stringify(m)).join('\n') : '(无)');
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------- 用例

// bob 在 mute/unmute 前后反复发消息确认状态：跨连接的命令处理顺序没有
// 保证，所以不靠固定 sleep，而是每发一条都等一个确定性回包
// （自己的广播 = 能说话；warn/MUTED = 被禁言），直到达到期望状态。
async function chatUntil(bob, expectMuted) {
  for (let attempt = 1; attempt <= 10; attempt++) {
    const text = `smoke-probe-${expectMuted ? 'muted' : 'unmuted'}-${attempt}-${randHex(4)}`;
    bob.send({ cmd: 'chat', text });
    const reply = await bob.waitFor(
      (m) => (m.cmd === 'chat' && m.type === 'chat' && m.nick === 'bob' && m.text === text)
        || (m.cmd === 'warn' && m.code === 'MUTED'),
      `bob 探活消息回包（第 ${attempt} 次）`,
    );
    const muted = reply.cmd === 'warn';
    if (muted === expectMuted) return reply;
    await sleep(150); // 对方的 mute/unmute 可能还没被处理，稍等再探
  }
  throw new Error(`bob 在 10 次探活后仍未达到期望状态（expectMuted=${expectMuted}）`);
}

async function runSteps(port) {
  const steps = [];
  const step = (name, fn) => steps.push({ name, fn });

  let alice;
  let bob;

  step('ping → pong', async () => {
    const probe = makeClient('probe', port);
    await probe.connect();
    probe.send({ cmd: 'ping' });
    const pong = await probe.waitFor((m) => m.cmd === 'pong', 'pong');
    assert(pong.cmd === 'pong', 'ping 应回 pong');
    probe.close();
  });

  step('getinfo → setinfo 后服务器关闭连接', async () => {
    const probe = makeClient('probe-getinfo', port);
    await probe.connect();
    probe.send({ cmd: 'getinfo' });
    const info = await probe.waitFor((m) => m.cmd === 'setinfo', 'setinfo');
    assert(typeof info.ver === 'string' && info.ver.length > 0, 'setinfo 应带 ver');
    assert(Array.isArray(info.channels) && info.channels.length === 0,
      `无人加入时 setinfo.channels 应为空数组，实际：${JSON.stringify(info.channels)}`);
    assert(info.notice === expectedNotice && info.notice.length === 500,
      `setinfo.notice 应为 ETC_NOTICE 截断到 500 字符，实际长度：${info.notice && info.notice.length}`);
    assertFreshTime(info, 'setinfo');
    await probe.waitClose();
  });

  step('alice/bob join 同房：bob 带 password 得 trip/key，alice 收 onlineAdd', async () => {
    alice = makeClient('alice', port);
    await alice.connect();
    alice.send({ cmd: 'join', channel: CHANNEL, nick: 'alice', color: '#12AbEF' });
    const aliceSet = await alice.waitFor((m) => m.cmd === 'onlineSet', 'alice 的 onlineSet');
    assert(Array.isArray(aliceSet.nicks), 'onlineSet.nicks 应为数组');
    assert(typeof aliceSet.ver === 'string' && aliceSet.ver.length > 0, 'onlineSet 应带 ver');
    // 自身身份字段：前端由 level/utype 派生 admin/member
    assert(aliceSet.nick === 'alice', 'onlineSet.nick 应为自身昵称 alice');
    assert(aliceSet.level === 1 && aliceSet.utype === 'USER',
      `普通用户 onlineSet 应带 level=1/utype=USER，实际：level=${aliceSet.level} utype=${aliceSet.utype}`);
    assert(Array.isArray(aliceSet.users)
      && aliceSet.users.some((u) => u.nick === 'alice' && u.level === 1 && u.utype === 'USER'),
      `onlineSet.users 应含自身结构化条目，实际：${JSON.stringify(aliceSet.users)}`);
    assert(aliceSet.color === '#12abef',
      `onlineSet.color 应为规范化小写 #12abef，实际：${JSON.stringify(aliceSet.color)}`);
    assert(aliceSet.users.some((u) => u.nick === 'alice' && u.color === '#12abef'),
      `onlineSet.users 自身条目应带 color，实际：${JSON.stringify(aliceSet.users)}`);
    assertFreshTime(aliceSet, 'alice 的 onlineSet');

    bob = makeClient('bob', port);
    await bob.connect();
    bob.send({ cmd: 'join', channel: CHANNEL, nick: 'bob', password: 'bob-' + randHex(8), color: '#12abef; background:url(x)' });
    const bobSet = await bob.waitFor((m) => m.cmd === 'onlineSet', 'bob 的 onlineSet');
    assert(Array.isArray(bobSet.nicks) && bobSet.nicks.includes('alice'),
      `bob 的 onlineSet.nicks 应包含 alice，实际：${JSON.stringify(bobSet.nicks)}`);
    assert(typeof bobSet.trip === 'string' && bobSet.trip.length > 0,
      '带 password join 的 onlineSet 应带 trip');
    assert(typeof bobSet.key === 'string' && bobSet.key.length > 0,
      '带 password join 的 onlineSet 应带 key');
    assert(bobSet.level === 1 && bobSet.utype === 'USER',
      `bob 的 onlineSet 应带自身 level/utype，实际：level=${bobSet.level} utype=${bobSet.utype}`);
    assert(Array.isArray(bobSet.users)
      && bobSet.users.some((u) => u.nick === 'alice' && u.level === 1 && u.utype === 'USER')
      && bobSet.users.some((u) => u.nick === 'bob' && u.level === 1 && u.utype === 'USER'
        && typeof u.trip === 'string' && u.trip.trim().length > 0),
      `bob 的 onlineSet.users 应含 alice/bob 及各自 level/utype，实际：${JSON.stringify(bobSet.users)}`);
    // 非法 color（CSS 注入载荷）必须被忽略：下发 null 且原文不出现
    assert(bobSet.color === null,
      `非法 color 应被忽略为 null，实际：${JSON.stringify(bobSet.color)}`);
    assert(!JSON.stringify(bobSet).includes('background'),
      '非法 color 原文不应出现在 onlineSet 中');
    assert(bobSet.users.some((u) => u.nick === 'alice' && u.color === '#12abef')
      && bobSet.users.some((u) => u.nick === 'bob' && u.color === null),
      `bob 的 onlineSet.users 应带各自 color，实际：${JSON.stringify(bobSet.users)}`);
    assertFreshTime(bobSet, 'bob 的 onlineSet');

    const add = await alice.waitFor(
      (m) => m.cmd === 'onlineAdd' && m.nick === 'bob',
      'alice 收到 bob 的 onlineAdd',
    );
    assert(add.nick === 'bob', 'onlineAdd.nick 应为 bob');
    assert(add.level === 1 && add.utype === 'USER',
      `onlineAdd 应带 level/utype，实际：level=${add.level} utype=${add.utype}`);
    assert(add.color === null,
      `onlineAdd 应带 color（bob 非法颜色为 null），实际：${JSON.stringify(add.color)}`);
    assertFreshTime(add, 'onlineAdd');
  });

  step('公共频道列表：getinfo/getchannels 列普通频道与人数，Pri_ 私房不列出', async () => {
    // priv 在 Pri_ 随机私房，solo 独占一个普通频道；此时 CHANNEL 有 alice/bob 两人
    const priv = makeClient('privy', port);
    await priv.connect();
    priv.send({ cmd: 'join', channel: 'Pri_smokepriv', nick: 'privy' });
    await priv.waitFor((m) => m.cmd === 'onlineSet', 'privy 的 onlineSet');
    const solo = makeClient('solo', port);
    await solo.connect();
    solo.send({ cmd: 'join', channel: 'smoke-solo', nick: 'solo' });
    await solo.waitFor((m) => m.cmd === 'onlineSet', 'solo 的 onlineSet');

    const assertChannels = (channels, label) => {
      assert(Array.isArray(channels), `${label} channels 应为数组`);
      assert(!channels.some((c) => c.name.startsWith('Pri_')),
        `${label} channels 绝不能列出 Pri_ 私房，实际：${JSON.stringify(channels)}`);
      assert(channels.length === 2
        && channels[0].name === CHANNEL && channels[0].count === 2
        && channels[1].name === 'smoke-solo' && channels[1].count === 1,
        `${label} channels 应按人数降序为 [{${CHANNEL},2},{smoke-solo,1}]，实际：${JSON.stringify(channels)}`);
    };

    const probe = makeClient('probe-channels', port);
    await probe.connect();
    probe.send({ cmd: 'getinfo' });
    const info = await probe.waitFor((m) => m.cmd === 'setinfo', '带频道的 setinfo');
    assertChannels(info.channels, 'setinfo');
    assert(info.notice === expectedNotice, 'setinfo.notice 应为截断后的公告');
    await probe.waitClose();

    // getchannels：回 publicchannels 且不关连接（可继续 ping）
    const probe2 = makeClient('probe-getchannels', port);
    await probe2.connect();
    probe2.send({ cmd: 'getchannels' });
    const pub = await probe2.waitFor((m) => m.cmd === 'publicchannels', 'publicchannels');
    assertChannels(pub.channels, 'publicchannels');
    assert(pub.notice === expectedNotice, 'publicchannels.notice 应与 setinfo 同口径');
    assertFreshTime(pub, 'publicchannels');
    probe2.send({ cmd: 'ping' });
    await probe2.waitFor((m) => m.cmd === 'pong', 'getchannels 后连接仍可 ping');
    probe2.close();
    priv.close();
    solo.close();
  });

  step('alice chat 全房广播，bob 收到', async () => {
    const text = 'hello from alice ' + randHex(4);
    alice.send({ cmd: 'chat', text });
    const msg = await bob.waitFor(
      (m) => m.cmd === 'chat' && m.type === 'chat' && m.nick === 'alice' && m.text === text,
      'bob 收到 alice 的 chat 广播',
    );
    assert(msg.text === text, '广播 text 应与发送一致');
    assert(msg.level === 1 && msg.utype === 'USER',
      `chat 应带 level/utype，实际：level=${msg.level} utype=${msg.utype}`);
    assert(msg.member === false && msg.admin === false,
      '无 trip 的普通用户 chat 也应带 member/admin 布尔字段');
    assert(msg.color === '#12abef',
      `chat 应带发送者 color，实际：${JSON.stringify(msg.color)}`);
    assertFreshTime(msg, 'chat 广播');
  });

  step('alice whisper bob，bob 收到 type=whisper', async () => {
    const text = 'psst bob ' + randHex(4);
    alice.send({ cmd: 'whisper', nick: 'bob', text });
    const msg = await bob.waitFor(
      (m) => m.cmd === 'chat' && m.type === 'whisper' && m.from === 'alice' && m.text === text,
      'bob 收到 alice 的 whisper',
    );
    assert(msg.from === 'alice', 'whisper.from 应为 alice');
    assert(msg.to === 'bob' && msg.level === 1 && msg.utype === 'USER',
      `whisper 应带 to/level/utype，实际：${JSON.stringify(msg)}`);
    assert(msg.color === '#12abef',
      `whisper 应带发送者 color，实际：${JSON.stringify(msg.color)}`);
    assertFreshTime(msg, 'whisper 接收侧');
    // 发送侧回显必须带 from=自己，前端靠它抑制自己的提醒音/未读
    const echo = await alice.waitFor(
      (m) => m.cmd === 'chat' && m.type === 'whisper' && m.text === text,
      'alice 收到自己的 whisper 回显',
    );
    assert(echo.from === 'alice' && echo.to === 'bob',
      `whisper 回显应带 from=alice/to=bob，实际：${JSON.stringify(echo)}`);
    assert(echo.color === '#12abef',
      `whisper 回显应带发送者 color，实际：${JSON.stringify(echo.color)}`);
    assertFreshTime(echo, 'whisper 回显');
  });

  step('alice invite bob，bob 收 info/INVITE 带 from 与 extraData.channel', async () => {
    alice.send({ cmd: 'invite', nick: 'bob' });
    const msg = await bob.waitFor(
      (m) => m.cmd === 'info' && m.code === 'INVITE',
      'bob 收到 INVITE',
    );
    // 前端读顶层 from（邀请人）与 extraData.channel（目标频道）
    assert(msg.from === 'alice', `INVITE 顶层 from 应为 alice，实际：${JSON.stringify(msg)}`);
    assert(msg.type === 'invite', 'INVITE 应带 type=invite');
    assert(msg.extraData && msg.extraData.from === 'alice'
      && msg.extraData.target === 'bob'
      && typeof msg.extraData.channel === 'string'
      && msg.extraData.channel.startsWith('Pri_'),
      `INVITE extraData 应含 from/target/channel，实际：${JSON.stringify(msg.extraData)}`);
    assertFreshTime(msg, 'INVITE');
    const sent = await alice.waitFor(
      (m) => m.cmd === 'info' && m.code === 'INVITE_SENT',
      'alice 收到 INVITE_SENT',
    );
    assert(sent.extraData && sent.extraData.from === 'alice'
      && sent.extraData.target === 'bob'
      && sent.extraData.channel === msg.extraData.channel,
      `INVITE_SENT extraData 应含 from/target/channel，实际：${JSON.stringify(sent.extraData)}`);
    assertFreshTime(sent, 'INVITE_SENT');
  });

  step('bob emote（/me），alice 收 info/EMOTE 带 type/from/level', async () => {
    const text = 'waves ' + randHex(4);
    bob.send({ cmd: 'me', text });
    const msg = await alice.waitFor(
      (m) => m.cmd === 'info' && m.code === 'EMOTE' && m.text === '@bob ' + text,
      'alice 收到 bob 的 EMOTE',
    );
    assert(msg.type === 'emote' && msg.from === 'bob' && msg.nick === 'bob',
      `EMOTE 应带 type=emote/from/nick，实际：${JSON.stringify(msg)}`);
    assert(msg.level === 1 && msg.utype === 'USER'
      && msg.member === false && msg.admin === false,
      `EMOTE 应带 level/utype/member/admin，实际：${JSON.stringify(msg)}`);
    assert(msg.color === null,
      `无颜色用户的 EMOTE color 应为 null，实际：${JSON.stringify(msg.color)}`);
    assertFreshTime(msg, 'EMOTE');

    const aliceText = 'smiles ' + randHex(4);
    alice.send({ cmd: 'chat', text: '/me ' + aliceText });
    const aliceMsg = await bob.waitFor(
      (m) => m.cmd === 'info' && m.code === 'EMOTE' && m.text === '@alice ' + aliceText,
      'bob 收到 alice 的 EMOTE',
    );
    assert(aliceMsg.color === '#12abef',
      `EMOTE 应带发送者 color，实际：${JSON.stringify(aliceMsg.color)}`);
  });

  step('bob /help 只回自己且只列普通用户命令', async () => {
    bob.send({ cmd: 'chat', text: '/help' });
    const help = await bob.waitFor(
      (m) => m.cmd === 'info' && m.code === 'HELP',
      'bob 的 info/HELP',
    );
    const names = (help.extraData && help.extraData.commands || []).map((c) => c.name);
    assert(JSON.stringify(names) === JSON.stringify(['help', 'me', 'w', 'r', 'kickme', 'elevate']),
      `普通用户 /help 应只列 6 条 level-1 命令，实际：${JSON.stringify(names)}`);
    assert(help.text.includes('/help') && help.text.includes('查看可用命令'),
      'HELP text 应含 /help 用法与中文说明');
    assert(!help.text.includes('/ban') && !help.text.includes('/stats')
      && !help.text.includes('/reload'),
      '普通用户 HELP 不应出现管理员/成员/root 命令');
    assertFreshTime(help, 'info/HELP');
    // 只回调用者：alice 发一条标记消息并等到自己的广播回声后，
    // 其历史中仍不应有 HELP（若误广播，HELP 必排在回声之前到达）
    const marker = 'help-marker ' + randHex(4);
    alice.send({ cmd: 'chat', text: marker });
    await alice.waitFor(
      (m) => m.cmd === 'chat' && m.type === 'chat' && m.nick === 'alice' && m.text === marker,
      'alice 的标记消息回声',
    );
    assert(!alice.history.some((m) => m.cmd === 'info' && m.code === 'HELP'),
      '/help 不应广播给同房其他人');
  });

  step('未知 cmd → warn/MALFORMED_COMMAND', async () => {
    bob.send({ cmd: 'definitelyNotACommand' });
    const warn = await bob.waitWarn('MALFORMED_COMMAND');
    assertFreshTime(warn, 'warn/MALFORMED_COMMAND');
  });

  step('系统命令名 heartbeat 作 cmd → MALFORMED_COMMAND 且连接仍可用', async () => {
    bob.send({ cmd: 'heartbeat' });
    await bob.waitWarn('MALFORMED_COMMAND');
    bob.send({ cmd: 'ping' });
    await bob.waitFor((m) => m.cmd === 'pong', 'heartbeat 后 bob 的 pong');
  });

  step('发送 JSON null 后进程存活，新连接可 join', async () => {
    const bad = makeClient('null-sender', port);
    await bad.connect();
    bad.send('null');
    // 契约允许回 warn 或直接断连；两种都不等死，关键是进程不崩
    await Promise.race([
      bad.waitFor((m) => m.cmd === 'warn', 'null 的 warn 回包', 2000).catch(() => null),
      bad.waitClose(2000).catch(() => null),
    ]);
    bad.close();
    assert(!serverExit, `发送 null 后服务器进程不应退出（exit=${JSON.stringify(serverExit)}）`);

    const carol = makeClient('carol', port);
    await carol.connect();
    carol.send({ cmd: 'join', channel: CHANNEL, nick: 'carol' });
    const carolSet = await carol.waitFor((m) => m.cmd === 'onlineSet', 'carol 的 onlineSet');
    assert(carolSet.nicks.includes('alice') && carolSet.nicks.includes('bob'),
      `carol 的 onlineSet.nicks 应包含 alice/bob，实际：${JSON.stringify(carolSet.nicks)}`);
    carol.close();
  });

  step('普通用户 bob 发 mute → warn/MALFORMED_COMMAND', async () => {
    bob.send({ cmd: 'mute', nick: 'alice', mins: '1' });
    await bob.waitWarn('MALFORMED_COMMAND');
  });

  step('alice elevate 错口令 → warn/ELEVATE_FAILED', async () => {
    alice.send({ cmd: 'elevate', passcode: 'wrong-' + randHex(8) });
    await alice.waitWarn('ELEVATE_FAILED');
  });

  step('alice elevate 正确口令 → info/PERMISSION_UPDATE', async () => {
    alice.send({ cmd: 'elevate', passcode: rootPasscode });
    const info = await alice.waitFor(
      (m) => m.cmd === 'info' && m.code === 'PERMISSION_UPDATE',
      'info/PERMISSION_UPDATE',
    );
    assert(info.code === 'PERMISSION_UPDATE', 'elevate 成功应回 PERMISSION_UPDATE');
    assert(info.extraData && info.extraData.level === 10 && info.extraData.utype === 'ROOT',
      `PERMISSION_UPDATE extraData 应带新 level/utype，实际：${JSON.stringify(info.extraData)}`);
    assertFreshTime(info, 'info/PERMISSION_UPDATE');
  });

  step('alice(root) /help 列全部 25 条命令，/stats 标题为 ETO-Chat', async () => {
    alice.send({ cmd: 'chat', text: '/help' });
    const help = await alice.waitFor(
      (m) => m.cmd === 'info' && m.code === 'HELP',
      'alice(root) 的 info/HELP',
    );
    const names = (help.extraData && help.extraData.commands || []).map((c) => c.name);
    assert(names.length === 25,
      `root /help 应列全部 25 条斜杠命令（原 24 + help），实际 ${names.length}：${JSON.stringify(names)}`);
    for (const expected of ['help', 'me', 'w', 'r', 'kickme', 'elevate', 'stats',
      'ban', 'banip', 'broadcast', 'ipcheck', 'lockroom', 'locksite', 'addmem',
      'delmem', 'mute', 'roomlist', 'unban', 'unbanall', 'unlockroom',
      'unlocksite', 'unmute', 'addadmin', 'deladmin', 'reload']) {
      assert(names.includes(expected), `root /help 应包含 /${expected}`);
    }
    alice.send({ cmd: 'chat', text: '/stats' });
    const stats = await alice.waitFor(
      (m) => m.cmd === 'info' && m.code === 'STATS',
      'alice 的 info/STATS',
    );
    assert(stats.text.startsWith('### ETO-Chat '),
      `/stats 标题应为 ETO-Chat，实际：${JSON.stringify(stats.text.slice(0, 40))}`);
    assert(!stats.text.includes('十字街') && !stats.text.includes('henrize'),
      '/stats 不应残留上游品牌/邮箱');
  });

  step('alice(root) mute bob 1 分钟，bob chat → warn/MUTED', async () => {
    alice.send({ cmd: 'mute', nick: 'bob', mins: '1' });
    await chatUntil(bob, true);
  });

  step('alice unmute bob 后 bob chat 成功广播', async () => {
    alice.send({ cmd: 'unmute', nick: 'bob' });
    const reply = await chatUntil(bob, false);
    assert(reply.cmd === 'chat' && reply.nick === 'bob', 'unmute 后 bob 的 chat 应广播成功');
    // alice 也应收到 bob 的这条广播
    await alice.waitFor(
      (m) => m.cmd === 'chat' && m.type === 'chat' && m.nick === 'bob' && m.text === reply.text,
      'alice 收到 bob unmute 后的 chat 广播',
    );
  });

  step('Origin 校验：恶意 Origin 403 拒绝，双回环 Origin 放行', async () => {
    const evil = makeClient('evil-origin', port, { headers: { Origin: 'https://evil.example' } });
    await evil.connect().then(
      () => { throw new Error('恶意 Origin 不应连接成功'); },
      (err) => assert(/403/.test(String(err && err.message)), `恶意 Origin 应 403，实际：${err}`),
    );
    evil.close();
    const local = makeClient('local-origin', port, { headers: { Origin: `http://127.0.0.1:${port}` } });
    await local.connect();
    local.send({ cmd: 'ping' });
    await local.waitFor((m) => m.cmd === 'pong', '双回环 Origin 的 pong');
    local.close();
  });

  step('文本上限：16001 字 chat → warn/TOO_LARGE 且不断开', async () => {
    bob.send({ cmd: 'chat', text: 'x'.repeat(16001) });
    await bob.waitWarn('TOO_LARGE');
    bob.send({ cmd: 'ping' });
    await bob.waitFor((m) => m.cmd === 'pong', 'TOO_LARGE 后 bob 的 pong');
  });

  step('密码最低 8 位：短密码 join → warn/PASSWORD_TOO_SHORT', async () => {
    const shorty = makeClient('shorty', port);
    await shorty.connect();
    shorty.send({ cmd: 'join', channel: CHANNEL, nick: 'shorty', password: 'short' });
    await shorty.waitWarn('PASSWORD_TOO_SHORT');
    shorty.close();
  });

  step('控制帧洪泛：40 个 ping 后连接被断开', async () => {
    const flooder = makeClient('ping-flooder', port);
    await flooder.connect();
    for (let i = 0; i < 40; i++) flooder.ws.ping();
    await flooder.waitClose();
    flooder.close();
  });

  let passed = 0;
  for (const { name, fn } of steps) {
    try {
      await fn();
      passed++;
      console.log(`ok ${passed}/${steps.length} - ${name}`);
    } catch (err) {
      console.error(`not ok - ${name}`);
      console.error(err.stack || String(err));
      console.error(diagnostics());
      throw new Error(`冒烟测试失败于用例「${name}」（已通过 ${passed}/${steps.length}）`);
    }
  }
  return steps.length;
}

// ---------------------------------------------------------------- 主流程

let exitCode = 0;
try {
  const port = await findFreePort();
  console.log(`启动服务器：node main.js（127.0.0.1:${port}，密钥经环境变量注入随机值）`);
  await startServer(port);
  const total = await runSteps(port);
  console.log(`冒烟测试全部通过（${total} 条用例）`);
} catch (err) {
  exitCode = 1;
  console.error(err.message || String(err));
  if (!String(err.message).includes('服务器输出')) {
    console.error(diagnostics());
  }
} finally {
  await stopServer();
}
process.exit(exitCode);
