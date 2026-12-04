// test/push-api.mjs — 网关侧推送接口与设备配额（端到端，真起网关）
// 覆盖：summary/meta 能力位、注册鉴权、测试推送、解除注册、5180 配额拒绝。

import { createGateway } from '../src/server.mjs';
import { createMockHost } from '../src/adapter/mock-host.mjs';
import { connect, httpJson } from './lib/wsclient.mjs';
import { createPushService, openPreview } from '../src/push.mjs';
import crypto from 'node:crypto';

const PORT = Number(process.env.PORT || 3187);
let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

const PREVIEW_KEY = crypto.randomBytes(32).toString('hex');
const APNS_TOKEN = crypto.randomBytes(32).toString('hex');
const calls = [];
const relayFetch = async (url, init) => {
  calls.push({ url, body: JSON.parse(init.body) });
  return { ok: true, status: 200, json: async () => ({ ok: true }) };
};
const push = createPushService({
  endpoint: 'https://relay.test', fetchImpl: relayFetch, log: () => {},
  desktopName: () => '测试机',
});

const host = createMockHost({ log: () => {} });
const gw = await createGateway({ host, port: PORT, dev: true, log: () => {}, pushService: push });
const { port } = await gw.start();
console.log(`\n推送接口自检 @ 127.0.0.1:${port}\n`);

// ---- 1. 未注册时：configured=true / registered=false，能力位打开 ----
{
  const summary = await httpJson({ port, path: '/mobile/v1/desktop/summary' });
  check('summary.push 已下发', summary.body?.push && typeof summary.body.push === 'object', JSON.stringify(summary.body?.push));
  check('configured=true / registered=false',
    summary.body.push.configured === true && summary.body.push.registered === false);
  check('快照不含密钥', !JSON.stringify(summary.body.push).includes(PREVIEW_KEY)
    && !JSON.stringify(summary.body.push).includes('cap_'), JSON.stringify(summary.body.push));
  const meta = await httpJson({ port, path: '/mobile/v1/meta/contract' });
  check('meta/contract features.push=true（跟随配置）', meta.body?.features?.push === true, JSON.stringify(meta.body?.features));
}

// ---- 2. 注册必须带设备凭证（手机侧调用） ----
const code = (await httpJson({ port, method: 'POST', path: '/mobile/v1/pairing/code', body: { deviceName: 'iPhone 测试' } })).body.code;
const redeem = await httpJson({
  port, method: 'POST', path: '/mobile/v1/pairing/redeem',
  body: { code, installId: 'ins_push', deviceName: 'iPhone 测试', platform: 'ios', appVersion: '0.3.16' },
});
const token = redeem.body?.deviceToken;
check('配对成功拿到凭证', Boolean(token));

{
  const noAuth = await httpJson({ port, method: 'POST', path: '/mobile/v1/push/register', body: { apnsToken: APNS_TOKEN, previewKey: PREVIEW_KEY } });
  check('无凭证注册 → 4001', noAuth.status === 401 && noAuth.body?.error?.code === 4001, JSON.stringify(noAuth.body));

  const bad = await httpJson({ port, method: 'POST', path: '/mobile/v1/push/register', token, body: { apnsToken: 'zzz', previewKey: PREVIEW_KEY } });
  check('非法 apnsToken → 4400', bad.status === 400 && bad.body?.error?.code === 4400, JSON.stringify(bad.body));

  const ok = await httpJson({ port, method: 'POST', path: '/mobile/v1/push/register', token, body: { apnsToken: APNS_TOKEN, previewKey: PREVIEW_KEY } });
  check('带凭证注册成功', ok.status === 200 && ok.body?.push?.registered === true, JSON.stringify(ok.body));
  check('注册请求打到中继 /v1/devices', calls[0]?.url === 'https://relay.test/v1/devices', calls[0]?.url);
  check('注册体用凭证里的 installId', calls[0]?.body?.installId === 'ins_push', JSON.stringify({ ...calls[0]?.body, apnsToken: '***', previewKey: '***' }));
}

// ---- 3. 测试推送（面板按钮）：密封内容可解密 ----
{
  const res = await httpJson({ port, method: 'POST', path: '/mobile/v1/push/test' });
  check('测试推送 200', res.status === 200, JSON.stringify(res.body));
  const ev = calls[1];
  check('打到 /v1/events 且 kind=completed', ev?.url === 'https://relay.test/v1/events' && ev.body.kind === 'completed');
  // 中继会把 taskId 拼进 apns-collapse-id； Date 对象模板串会因空格/括号被 APNs 拒。
  check('测试推送 taskId 是紧凑时间戳（可安全做 collapse-id）', /^test_\d+$/.test(ev?.body?.taskId ?? ''), ev?.body?.taskId);
  const preview = openPreview(PREVIEW_KEY, ev.body.sealedPreview);
  check('测试通知密封内容正确', preview.t === '测试通知', JSON.stringify(preview));
  check('快照记录最近投递', res.body?.push?.lastDeliveryAt !== null, JSON.stringify(res.body?.push));
}

// ---- 4. 状态查询与解除 ----
{
  const st = await httpJson({ port, path: '/mobile/v1/push/status' });
  check('状态接口回 registered=true', st.status === 200 && st.body?.push?.registered === true);
  const un = await httpJson({ port, method: 'POST', path: '/mobile/v1/push/unregister' });
  check('解除注册 → registered=false', un.status === 200 && un.body?.push?.registered === false, JSON.stringify(un.body));
  const after = await httpJson({ port, path: '/mobile/v1/push/status' });
  check('解除后状态一致', after.body?.push?.registered === false);
}

// ---- 5. 生产路径：WS hello 携带 apnsToken/previewKey 自动注册 ----
{
  const ticket = (await httpJson({ port, method: 'POST', path: '/mobile/v1/ws-ticket', token })).body.ticket;
  const client = await connect({ port, protocols: ['dsh.v1', `ticket.${ticket}`] });
  const before = calls.length;
  client.send({
    t: 'hello', protocolVersion: '1.0', caps: ['tasks.read'],
    deviceId: redeem.body.deviceId, installId: 'ins_push',
    apnsToken: APNS_TOKEN, previewKey: PREVIEW_KEY,
  });
  const ready = await client.until((j) => j?.t === 'ready');
  check('hello 携带推送字段仍握手成功', Boolean(ready?.json?.gen), JSON.stringify(ready?.json));
  let registered = false;
  for (let i = 0; i < 20 && !registered; i += 1) {
    await new Promise((r) => setTimeout(r, 50));
    const st = await httpJson({ port, path: '/mobile/v1/push/status' });
    registered = st.body?.push?.registered === true;
  }
  check('hello 后自动注册到中继', registered);
  const call = calls.slice(before).find((c) => c.url.endsWith('/v1/devices'));
  check('注册用的是凭证里的 installId', call?.body?.installId === 'ins_push', JSON.stringify({ ...call?.body, apnsToken: '***' }));
  client.close?.();
}

// ---- 6. 手机连接上限（免费 2 台）→ 5180 ----
{
  const pair = async (installId) => {
    const c = (await httpJson({ port, method: 'POST', path: '/mobile/v1/pairing/code', body: { deviceName: installId } })).body.code;
    return httpJson({ port, method: 'POST', path: '/mobile/v1/pairing/redeem', body: { code: c, installId, deviceName: installId } });
  };
  const second = await pair('ins_second');
  check('第 2 台配对成功', second.status === 200, JSON.stringify(second.body));
  const third = await pair('ins_third');
  check('第 3 台 → 409 / 5180', third.status === 409 && third.body?.error?.code === 5180,
    `${third.status} ${JSON.stringify(third.body?.error)}`);
  check('5180 带回 limit=2 与 activeDevices=2',
    third.body?.error?.limit === 2 && third.body?.error?.activeDevices === 2, JSON.stringify(third.body?.error));

  const summary = await httpJson({ port, path: '/mobile/v1/desktop/summary' });
  check('summary.maxDevices=2（免费档）', summary.body?.pairing?.maxDevices === 2, String(summary.body?.pairing?.maxDevices));
  check('maxDevicesSource=entitlement', summary.body?.pairing?.maxDevicesSource === 'entitlement');
  check('被拒后仍是 2 台（没有偷偷挤掉）', summary.body?.pairing?.devices?.length === 2,
    String(summary.body?.pairing?.devices?.length));
}

await gw.stop?.();
console.log(`\n结果：${pass} 通过 / ${failures.length} 失败`);
if (failures.length) process.exit(1);
