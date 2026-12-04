// test/worker.mjs — 推送中继 Worker 的行为测试（无网络、无真实 APNs）
// 用内存 KV + 注入 postApns/signApnsJwt 验证：闸门、注册、上报载荷契约、
// 去重、限频、410 摘除。APNs 真实投递由 verify-apns.mjs 另外验。

import { handleRequest } from '../src/worker.mjs';

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

class FakeKV {
  constructor() { this.map = new Map(); }
  async get(k) { return this.map.has(k) ? this.map.get(k) : null; }
  async put(k, v) { this.map.set(k, String(v)); }
  async delete(k) { this.map.delete(k); }
}

const APNS_TOKEN = 'a'.repeat(64);
const PREVIEW_KEY = 'b'.repeat(64);
const CAP = 'cap_' + 'c'.repeat(48);

function makeEnv({ relayToken = null } = {}) {
  return {
    DEVICES: new FakeKV(),
    APNS_ENVIRONMENT: 'development',
    APNS_TOPIC: 'com.yelter.dshmobile',
    APNS_TEAM_ID: 'TEAM',
    APNS_KEY_ID: 'KID',
    APNS_PRIVATE_KEY: 'unused',
    ...(relayToken ? { RELAY_TOKEN: relayToken } : {}),
  };
}

function collector(result = { ok: true }) {
  const calls = [];
  return {
    calls,
    deps: {
      signApnsJwt: async () => 'test.jwt.token',
      postApns: async (env, jwt, token, payload) => {
        calls.push({ jwt, token, payload });
        return typeof result === 'function' ? result(payload) : result;
      },
    },
  };
}

const post = (path, body, headers = {}) => new Request(`https://relay.test${path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

const register = (env, extra = {}) => handleRequest(post('/v1/devices', {
  installId: 'ins_1', apnsToken: APNS_TOKEN, previewKey: PREVIEW_KEY, capabilityToken: CAP, ...extra,
}), env);

const event = (env, deps, extra = {}) => handleRequest(post('/v1/events', {
  capabilityToken: CAP, desktopId: 'desk_1', taskId: 'tsk_1', kind: 'attention',
  todoId: 'todo_1', sealedPreview: 'c2VhbGVk', desktopName: 'Mac mini', ...extra,
}), env, deps);

// ---- 1. 健康检查不泄密 ----
{
  const env = makeEnv({ relayToken: 'gate-secret' });
  const res = await handleRequest(new Request('https://relay.test/healthz'), env);
  const body = await res.json();
  check('healthz 200 且 ok', res.status === 200 && body.ok === true, JSON.stringify(body));
  check('healthz 不回任何密钥字段', !('RELAY_TOKEN' in body) && !('APNS_PRIVATE_KEY' in body), JSON.stringify(body));
}

// ---- 2. 闸门：配了 RELAY_TOKEN 就必须带 ----
{
  const env = makeEnv({ relayToken: 'gate-secret' });
  const res = await handleRequest(post('/v1/devices', { installId: 'x' }), env);
  check('缺网关头 → 401', res.status === 401, String(res.status));
  const ok = await handleRequest(post('/v1/devices', {
    installId: 'x', apnsToken: APNS_TOKEN, previewKey: PREVIEW_KEY, capabilityToken: CAP,
  }, { 'x-dsh-relay-token': 'gate-secret' }), env);
  check('带头后放行', ok.status === 200, String(ok.status));
  const wrong = await handleRequest(post('/v1/events', { capabilityToken: CAP, taskId: 't', kind: 'completed' },
    { 'x-dsh-relay-token': 'wrong' }), env);
  check('错误令牌 → 401', wrong.status === 401, String(wrong.status));
  const healthNoHeader = await handleRequest(new Request('https://relay.test/healthz'), env);
  check('healthz 不受闸门影响', healthNoHeader.status === 200);
}

// ---- 3. 注册字段校验 ----
{
  const env = makeEnv();
  const res = await handleRequest(post('/v1/devices', { installId: 'only' }), env);
  check('缺字段 → 400 missing_field', res.status === 400 && (await res.json()).error === 'missing_field');
  const ok = await register(env);
  check('完整注册 → 200', ok.status === 200);
  check('设备写入 KV（cap 与 dev 双向索引）',
    (await env.DEVICES.get(`cap:${CAP}`)) !== null && (await env.DEVICES.get('dev:ins_1')) === CAP);
  const badJson = await handleRequest(new Request('https://relay.test/v1/devices', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops',
  }), env);
  check('非法 JSON → 400 bad_json', badJson.status === 400 && (await badJson.json()).error === 'bad_json');
}

// ---- 4. 上报载荷契约（与 iOS/NSE 严格对齐） ----
{
  const env = makeEnv();
  await register(env);
  const { deps, calls } = collector();
  const res = await event(env, deps);
  check('上报 → 200', res.status === 200, String(res.status));
  const payload = calls[0]?.payload;
  check('走了注入的签名与投递', calls.length === 1 && calls[0].jwt === 'test.jwt.token');
  check('aps.mutable-content=1（NSE 才会介入）', payload?.aps?.['mutable-content'] === 1, JSON.stringify(payload?.aps));
  check('attention + todoId → category=dsh.approval', payload?.aps?.category === 'dsh.approval', JSON.stringify(payload?.aps));
  check('taskId/todoId 放 aps 外层（App 现有解析不改）',
    payload?.taskId === 'tsk_1' && payload?.todoId === 'todo_1' && payload?.kind === 'attention');
  check('sealedPreview 原样透传', payload?.sealedPreview === 'c2VhbGVk');
  check('占位文案含电脑名，不含任务正文', payload?.aps?.alert?.body?.includes('Mac mini')
    && !JSON.stringify(payload).includes('写入'), JSON.stringify(payload?.aps?.alert));
  check('投递到设备的 APNs token', calls[0].token === APNS_TOKEN);

  const completed = await event(env, deps, { taskId: 'tsk_2', kind: 'completed', todoId: undefined });
  check('completed 不带 category', calls[1]?.payload?.aps?.category === undefined, JSON.stringify(calls[1]?.payload?.aps));
  check('completed 也回 200', completed.status === 200);
}

// ---- 5. 未知设备 / 非法 kind / 缺 taskId ----
{
  const env = makeEnv();
  const unknown = await event(env, collector().deps);
  check('未注册的 capabilityToken → 403 unknown_device', unknown.status === 403 && (await unknown.json()).error === 'unknown_device');
  await register(env);
  const badKind = await event(env, collector().deps, { kind: 'spam' });
  check('非法 kind → 400 bad_kind', badKind.status === 400);
  const noTask = await event(env, collector().deps, { taskId: undefined });
  check('缺 taskId → 400', noTask.status === 400);
}

// ---- 6. 去重：同 taskId+todoId+kind 只投一次 ----
{
  const env = makeEnv();
  await register(env);
  const { deps, calls } = collector();
  await event(env, deps);
  const second = await event(env, deps);
  const body = await second.json();
  check('第二次同事件被去重', body.deduped === true, JSON.stringify(body));
  check('APNs 只投一次', calls.length === 1, String(calls.length));
  const other = await event(env, deps, { todoId: 'todo_2' });
  check('不同 todoId 不去重', (await other.json()).deduped === undefined && calls.length === 2);
}

// ---- 7. 限频：同设备每分钟 20 条 ----
{
  const env = makeEnv();
  await register(env);
  const { deps, calls } = collector();
  let limited = null;
  for (let i = 0; i < 21; i += 1) {
    const res = await event(env, deps, { taskId: `tsk_${i}` });
    if (res.status === 429) { limited = await res.json(); break; }
  }
  check('第 21 条 → 429 rate_limited', limited?.error === 'rate_limited', JSON.stringify(limited));
  check('限频带 retryAfterMs', typeof limited?.retryAfterMs === 'number');
  check('限频后不再投递（共 20 次）', calls.length === 20, String(calls.length));
}

// ---- 8. APNs 410：摘除失效设备 ----
{
  const env = makeEnv();
  await register(env);
  let n = 0;
  const deps = {
    signApnsJwt: async () => 'jwt',
    postApns: async () => {
      n += 1;
      return { ok: false, status: 410, reason: 'Unregistered' };
    },
  };
  const res = await event(env, deps, { taskId: 'tsk_dead' });
  const deadBody = await res.json();
  // APNs 给的 reason 原样透出（Unregistered），不吞成笼统 apns_502——排查时差别很大。
  check('APNs 410 → 502 且透出真实 reason',
    res.status === 502 && deadBody.code === 'Unregistered', JSON.stringify(deadBody));
  check('410 后注册被摘除', (await env.DEVICES.get(`cap:${CAP}`)) === null);
  const again = await event(env, deps, { taskId: 'tsk_dead2' });
  check('再推 → 403（不再打一堵墙）', again.status === 403 && n === 1, `${again.status}/${n}`);
}

// ---- 9. 未知路径 ----
{
  const env = makeEnv();
  const res = await handleRequest(new Request('https://relay.test/v1/nope', { method: 'POST' }), env);
  check('未知路径 → 404', res.status === 404);
}

// ---- 10. APNs 环境自动识别（Debug 包 sandbox 与 TestFlight production 共存） ----
{
  const env = makeEnv();
  env.APNS_ENVIRONMENT = 'auto';
  await register(env);
  const seen = [];
  const deps = {
    signApnsJwt: async () => 'jwt',
    postApns: async (_e, _jwt, _token, _payload, envName) => {
      seen.push(envName);
      // 模拟「sandbox 令牌」：production 环境不认，回 BadDeviceToken
      return envName === 'production'
        ? { ok: false, status: 400, reason: 'BadDeviceToken' }
        : { ok: true };
    },
  };
  const res = await event(env, deps, { taskId: 'tsk_auto1' });
  check('auto：production 被拒后自动回退 sandbox 并成功', res.status === 200, String(res.status));
  check('auto：尝试顺序 production → development', seen.join(',') === 'production,development', seen.join(','));

  seen.length = 0;
  const second = await event(env, deps, { taskId: 'tsk_auto2' });
  check('auto：第二次直接命中缓存环境（只打一次）', seen.join(',') === 'development', seen.join(','));
  check('auto：第二次仍 200', second.status === 200);
  check('auto：命中环境写入 KV', (await env.DEVICES.get('env:ins_1')) === 'development');

  await register(env, { apnsToken: 'f'.repeat(64) });
  check('换包/重装后环境缓存作废', (await env.DEVICES.get('env:ins_1')) === null);
}

// ---- 11. 显式环境锁死：绝不回退（自托管要确定性） ----
{
  const env = makeEnv(); // APNS_ENVIRONMENT = development
  await register(env);
  const seen = [];
  const deps = {
    signApnsJwt: async () => 'jwt',
    postApns: async (_e, _jwt, _t, _p, envName) => {
      seen.push(envName);
      return { ok: false, status: 400, reason: 'BadDeviceToken' };
    },
  };
  const res = await event(env, deps, { taskId: 'tsk_fixed' });
  check('显式 development 不回退（只打一次）', seen.length === 1 && seen[0] === 'development', seen.join(','));
  check('不回退时透出真实 reason', (await res.json()).code === 'BadDeviceToken');
}

// ---- 12. 非「环境不匹配」类错误不换环境（避免白打 + 掩盖原因） ----
{
  const env = makeEnv();
  env.APNS_ENVIRONMENT = 'auto';
  await register(env);
  let n = 0;
  const deps = {
    signApnsJwt: async () => 'jwt',
    postApns: async () => { n += 1; return { ok: false, status: 400, reason: 'DeviceTokenNotForTopic' }; },
  };
  const res = await event(env, deps, { taskId: 'tsk_topic' });
  check('BadDeviceToken 之外不换环境', n === 1, String(n));
  check('Topic 错时透出真实 reason', (await res.json()).code === 'DeviceTokenNotForTopic');
}

console.log(`\n结果：${pass} 通过 / ${failures.length} 失败`);
if (failures.length) process.exit(1);
