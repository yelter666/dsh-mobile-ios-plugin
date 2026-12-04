// test/push.mjs — 推送中继客户端（Phase B / T7）
// 覆盖：密封预览与 iOS 契约一致、注册/上报报文、未注册降级、中继拒绝、
// 本地限频、事件映射、快照不泄密钥、跨进程持久化。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  createPushService, sealPreview, openPreview, notificationForFrame,
} from '../src/push.mjs';

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

const KEY = crypto.randomBytes(32).toString('hex');
const TOKEN = crypto.randomBytes(32).toString('hex');

// ---- 1. 密封契约（必须与 ios/Shared/DSHPushCrypto.swift 一致） ----
{
  const sealed = sealPreview(KEY, { title: '待批', body: '写入 src/a.mjs' });
  const buf = Buffer.from(sealed, 'base64');
  check('密文为 base64 且长度 = 12 + 明文 + 16', buf.length === 12 + buf.length - 12,
    `${buf.length}`);
  const opened = openPreview(KEY, sealed);
  check('解密回原文（t/b 字段）', opened.t === '待批' && opened.b === '写入 src/a.mjs', JSON.stringify(opened));
  check('同一明文两次加密结果不同（随机 nonce）', sealPreview(KEY, { title: 'a', body: 'b' }) !== sealPreview(KEY, { title: 'a', body: 'b' }));
  let err = null;
  try { sealPreview('abcd', { title: 'x', body: 'y' }); } catch (e) { err = e; }
  check('非 32 字节密钥直接报错（不降级明文）', Boolean(err));
  let tamper = null;
  try {
    const bad = Buffer.from(sealed, 'base64');
    bad[bad.length - 1] ^= 0xff; // 破坏 tag
    openPreview(KEY, bad.toString('base64'));
  } catch (e) { tamper = e; }
  check('篡改密文解密失败（GCM 认证生效）', Boolean(tamper));
}

// ---- 2. 注册：报文与凭据不出手机 ----
function fakeRelay({ failRegister = false, failEvent = false, eventBody = {} } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, body });
    if (url.endsWith('/v1/devices')) {
      if (failRegister) return { ok: false, status: 502, json: async () => ({ error: 'apns_down' }) };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (failEvent) return { ok: false, status: 502, json: async () => ({ error: 'apns_bad' }) };
    return { ok: true, status: 200, json: async () => ({ ok: true, ...eventBody }) };
  };
  return { calls, fetchImpl };
}

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-push-')), 'push.json');

{
  const { calls, fetchImpl } = fakeRelay();
  const svc = createPushService({
    endpoint: 'https://relay.test', relayToken: 'relay-secret', fetchImpl,
    log: () => {}, desktopName: () => '大葉的 Mac mini',
  });
  check('未注册时 configured=true / registered=false', svc.configured === true && svc.registered === false);

  const r = await svc.register({ apnsToken: TOKEN, previewKey: KEY, installId: 'ins_1' });
  check('注册成功', r.ok === true, JSON.stringify(r));
  const call = calls[0];
  check('注册走 POST /v1/devices', call.url === 'https://relay.test/v1/devices', call.url);
  check('注册体含 installId/apnsToken/previewKey/capabilityToken',
    call.body.installId === 'ins_1' && call.body.apnsToken === TOKEN
    && call.body.previewKey === KEY && /^cap_[0-9a-f]{48}$/.test(call.body.capabilityToken),
    JSON.stringify({ ...call.body, apnsToken: '***', previewKey: '***' }));
  check('中继闸门令牌走请求头而非 body',
    call.headers['x-dsh-relay-token'] === 'relay-secret' && !('relayToken' in call.body));

  // ---- 3. 事件上报：密封预览可被手机密钥解开 ----
  const n = await svc.notify({ kind: 'attention', taskId: 'tsk_1', todoId: 'todo_1', title: '有请求等待你的决定', body: '写入 a.mjs' });
  check('上报成功', n.ok === true, JSON.stringify(n));
  const ev = calls[1];
  check('上报走 POST /v1/events', ev.url === 'https://relay.test/v1/events', ev.url);
  check('上报体字段齐全', ev.body.taskId === 'tsk_1' && ev.body.todoId === 'todo_1'
    && ev.body.kind === 'attention' && ev.body.desktopId?.startsWith('desk_')
    && ev.body.desktopName === '大葉的 Mac mini', JSON.stringify({ ...ev.body, sealedPreview: '***' }));
  const preview = openPreview(KEY, ev.body.sealedPreview);
  check('密封预览可用手机密钥解开（端到端契约）',
    preview.t === '有请求等待你的决定' && preview.b === '写入 a.mjs', JSON.stringify(preview));

  // ---- 4. 快照不泄密 ----
  const snap = svc.snapshot();
  const json = JSON.stringify(snap);
  check('快照不含 previewKey / capabilityToken / apnsToken',
    !json.includes(KEY) && !json.includes('cap_') && !json.includes(TOKEN), json);
  check('快照含 registered 与中继主机名',
    snap.registered === true && snap.relayHost === 'relay.test', JSON.stringify(snap));
  check('快照记录最近投递时间', typeof snap.lastDeliveryAt === 'string');
}

// ---- 5. 未配置 / 未注册 / 中继拒绝 ----
{
  const off = createPushService({ endpoint: null, log: () => {} });
  check('未配置中继 → configured=false', off.configured === false);
  const r = await off.notify({ kind: 'completed', taskId: 't', title: 'a', body: 'b' });
  check('未配置时上报返回 not_configured（不抛错）', r.reason === 'not_configured', JSON.stringify(r));

  const { fetchImpl } = fakeRelay();
  const svc = createPushService({ endpoint: 'https://relay.test', fetchImpl, log: () => {} });
  const nr = await svc.notify({ kind: 'completed', taskId: 't', title: 'a', body: 'b' });
  check('未注册时上报返回 not_registered', nr.reason === 'not_registered', JSON.stringify(nr));

  const bad = await svc.register({ apnsToken: 'not-hex', previewKey: KEY, installId: 'x' });
  check('非法 apnsToken 被拒（bad_apns_token）', bad.reason === 'bad_apns_token', JSON.stringify(bad));

  const failing = createPushService({ endpoint: 'https://relay.test', fetchImpl: fakeRelay({ failRegister: true }).fetchImpl, log: () => {} });
  const fr = await failing.register({ apnsToken: TOKEN, previewKey: KEY, installId: 'x' });
  check('中继拒绝注册 → relay_rejected 且记 lastError',
    fr.reason === 'relay_rejected' && failing.snapshot().lastError?.reason === 'relay_rejected',
    JSON.stringify({ fr, err: failing.snapshot().lastError }));
  check('注册失败不留下半截凭据（registered 仍 false）', failing.registered === false);
}

// ---- 6. 本地限频：20 条/分钟后不再打网络 ----
{
  let now = 1_000_000;
  const { calls, fetchImpl } = fakeRelay();
  const svc = createPushService({ endpoint: 'https://relay.test', fetchImpl, log: () => {}, clock: () => now });
  await svc.register({ apnsToken: TOKEN, previewKey: KEY, installId: 'x' });
  const before = calls.length;
  let okCount = 0;
  for (let i = 0; i < 25; i += 1) {
    const r = await svc.notify({ kind: 'completed', taskId: `t_${i}`, title: 'a', body: 'b' });
    if (r.ok) okCount += 1;
    now += 100;
  }
  check('一分钟内最多放行 20 条', okCount === 20, String(okCount));
  check('超出后不再打中继（网络调用 = 注册 1 + 20）', calls.length - before === 20, String(calls.length - before));
  now += 61_000;
  const after = await svc.notify({ kind: 'completed', taskId: 't_late', title: 'a', body: 'b' });
  check('窗口滑过后恢复', after.ok === true, JSON.stringify(after));
}

// ---- 7. 事件映射：只推两种，日志/产物不推 ----
{
  check('待批 todo → attention', (() => {
    const n = notificationForFrame({ taskId: 't1', kind: 'todo', data: { state: 'pending', type: 'approval', todoId: 'todo_1', prompt: '写入 a.mjs' } });
    return n?.kind === 'attention' && n.todoId === 'todo_1' && n.title.includes('等待');
  })());
  check('todo resolved 不推', notificationForFrame({ taskId: 't1', kind: 'todo', data: { state: 'resolved', type: 'approval' } }) === null);
  check('任务完成 → completed', notificationForFrame({ taskId: 't1', kind: 'state', data: { status: 'completed' } })?.kind === 'completed');
  check('running 状态不推', notificationForFrame({ taskId: 't1', kind: 'state', data: { status: 'running' } }) === null);
  check('log/artifact 不推', notificationForFrame({ taskId: 't1', kind: 'log', data: {} }) === null
    && notificationForFrame({ taskId: 't1', kind: 'artifact', data: {} }) === null);
  check('无 taskId 不推（中继按 taskId 去重）', notificationForFrame({ kind: 'todo', data: { state: 'pending', type: 'approval' } }) === null);
  const long = notificationForFrame({ taskId: 't2', kind: 'todo', data: { state: 'pending', type: 'approval', prompt: 'x'.repeat(400) } });
  check('超长 prompt 被截断', long.body.length <= 120, String(long.body.length));
}

// ---- 8. 持久化：重启后仍是已注册，且文件不含 apnsToken ----
{
  const file = tmpFile();
  const { fetchImpl } = fakeRelay();
  const a = createPushService({ file, endpoint: 'https://relay.test', fetchImpl, log: () => {} });
  await a.register({ apnsToken: TOKEN, previewKey: KEY, installId: 'ins_1' });
  const raw = fs.readFileSync(file, 'utf8');
  check('状态文件不含 apnsToken 明文', !raw.includes(TOKEN));
  check('状态文件权限 0600', (fs.statSync(file).mode & 0o777) === 0o600,
    (fs.statSync(file).mode & 0o777).toString(8));

  const b = createPushService({ file, endpoint: 'https://relay.test', fetchImpl: fakeRelay().fetchImpl, log: () => {} });
  check('重启后仍是已注册（无需手机重新上报）', b.registered === true);
  const n = await b.notify({ kind: 'completed', taskId: 't', title: 'a', body: 'b' });
  check('重启后可直接上报', n.ok === true, JSON.stringify(n));

  b.unregister();
  check('解除注册后 registered=false', b.registered === false);
  check('解除后重新加载仍为未注册',
    createPushService({ file, endpoint: 'https://relay.test', log: () => {} }).registered === false);
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
}

console.log(`\n结果：${pass} 通过 / ${failures.length} 失败`);
if (failures.length) process.exit(1);
