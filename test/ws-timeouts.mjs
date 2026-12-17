// test/ws-timeouts.mjs — 隧道路径的握手/票据容忍度回归（0.6.3）
//
// 背景（真机踩坑）：经 Cloudflare 固定地址隧道时，单次请求可能要数秒到十几秒。
// 原先「hello 5s 超时 → reject 4004」会把健康但迟到的连接判成协议不兼容：
// 客户端把 4004 当致命错误，直接停掉实时通道，表现为「远程连不上、多切几次才好」。
// 这里锁死两条：
//   1. 握手超时上限足够宽（≥15s），且超时用的是**可重试**的 4007 而非致命 4004；
//   2. 一次性票据窗口足够宽（≥60s），且仍是一次性（用后即焚、过期作废）。
//
// 跑法：cd gateway && node test/ws-timeouts.mjs

import http from 'node:http';
import { attachWebSocket, TicketStore, TICKET_TTL_MS, HELLO_TIMEOUT_MS } from '../src/ws.mjs';
import { connect } from './lib/wsclient.mjs';

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failures.push({ name, detail });
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

// ---- 1. 常量回归：不再回到 5s / 30s 的局域网口径 ----
console.log('\n超时上限');
check('hello 握手超时 ≥ 15s（隧道路径够用）', HELLO_TIMEOUT_MS >= 15_000, String(HELLO_TIMEOUT_MS));
check('票据 TTL ≥ 60s（取票→升级的慢链路够用）', TICKET_TTL_MS >= 60_000, String(TICKET_TTL_MS));

// ---- 2. TicketStore 一次性语义不变 ----
console.log('\n一次性票据');
{
  let now = 1_000_000;
  const store = new TicketStore({ now: () => now });
  const issued = store.issue('dev_t');
  check('签发回报有效秒数与常量一致', issued.expiresInSec === TICKET_TTL_MS / 1000, String(issued.expiresInSec));
  check('窗口内可消费一次', store.consume(issued.ticket)?.deviceId === 'dev_t');
  check('同一张票第二次消费失败（一次性）', store.consume(issued.ticket) === null);

  const late = store.issue('dev_t');
  now += TICKET_TTL_MS + 1;
  check('过期票据不可消费', store.consume(late.ticket) === null);
  check('过期票据也不可预查（远程门 peek）', store.peek(late.ticket) === null);
}

// ---- 3. 握手超时：用可重试码 4007 + 1008 关闭；按时 hello 不受影响 ----
const DEVICE = { deviceId: 'dev_t', installId: 'ins_t' };
const core = {
  addSession(s) {
    const session = { ...s, ready: false, device: DEVICE, lastFrameAt: Date.now(), sent: 0 };
    this.last = session;
    return session;
  },
  removeSession() {},
  handleHello(session) {
    session.ready = true;
    session.send({ t: 'ready', gen: 'gen_test', resumeFrom: 1, resumed: 0, gap: false });
  },
};
const pairing = {
  byDeviceId: new Map([[DEVICE.deviceId, DEVICE]]),
  touchDevice() {},
  renameDevice() {},
};
const tickets = new TicketStore();
const logs = [];
const server = http.createServer((_req, res) => res.end('ok'));
attachWebSocket(server, { core, pairing, tickets, log: (line) => logs.push(line), helloTimeoutMs: 120 });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const authHeaders = () => {
  const { ticket } = tickets.issue(DEVICE.deviceId);
  return { Authorization: `Ticket ${ticket}` };
};

console.log('\n握手超时语义');
try {
  const c1 = await connect({ port, protocols: ['dsh.v1'], headers: authHeaders() });
  const reject = await c1.until((j) => j?.t === 'reject', 2000);
  const closed = await c1.waitClose(2000);
  check('超时 reject 用可重试的 4007（不是致命的 4004）', reject.json?.code === 4007, JSON.stringify(reject.json));
  check('超时后以 1008 关闭连接', closed.code === 1008, String(closed.code));
  c1.close();
} catch (err) {
  check('超时场景走完', false, err.message);
}

console.log('\n按时 hello 不受影响');
try {
  const c2 = await connect({ port, protocols: ['dsh.v1'], headers: authHeaders() });
  c2.send({ t: 'hello', protocolVersion: '1.0', caps: [] });
  const ready = await c2.until((j) => j?.t === 'ready', 2000);
  check('窗口内 hello → ready', ready.json?.t === 'ready', JSON.stringify(ready.json));
  await new Promise((r) => setTimeout(r, 220));
  // 超时计时器必须在 hello 时清掉：再等一个窗口，连接不该冒出 reject/关闭
  const c3 = await connect({ port, protocols: ['dsh.v1'], headers: authHeaders() });
  c3.send({ t: 'hello', protocolVersion: '1.0', caps: [] });
  await c3.until((j) => j?.t === 'ready', 2000);
  await new Promise((r) => setTimeout(r, 220));
  let leaked = null;
  try {
    leaked = await c3.next(50);
  } catch {
    /* 超时 = 没有多余帧，正是期望 */
  }
  check('hello 后超时计时器已清除（无多余 reject）', leaked === null, JSON.stringify(leaked?.json));
  c2.close();
  c3.close();
} catch (err) {
  check('正常握手场景走完', false, err.message);
}

console.log('\n可观测性');
try {
  await connect({ port, protocols: ['dsh.v1'], headers: { Authorization: 'Ticket tkt_not_a_real_ticket' } });
  check('无效票据应被拒绝', false, '竟然升级成功');
} catch (err) {
  check('无效票据 → HTTP 401', err.status === 401, `${err.status} ${err.message}`);
}
check('握手拒绝会写日志（不再静默）', logs.some((l) => l.includes('deny 401 4001')), logs.slice(-3).join(' | '));

server.closeAllConnections?.();
await new Promise((resolve) => server.close(resolve));

console.log(`\n结果：${pass} 通过 / ${failures.length} 失败`);
if (failures.length) {
  for (const f of failures) console.log(`  FAIL ${f.name} ${f.detail}`);
  process.exit(1);
}
process.exit(0);
