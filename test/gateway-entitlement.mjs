// test/gateway-entitlement.mjs — 远程门接线回归（P2）
//
// 验签内核由 test/entitlement.mjs 覆盖；这里只验"接线"：
//   · 局域网请求永远放行（fail-open，订阅不能把用户锁在自家 Wi-Fi 外）；
//   · 远程请求在 enforce 下没有 Pro 返回 402/4030（不是 403"连不上"）；
//   · 有 Pro、或豁免路径、或门关着，都必须照常 200；
//   · /entitlement 自身必须可读——否则 App 连 Paywall 都弹不出来。

import { createGateway } from '../src/server.mjs';
import { createMockHost } from '../src/adapter/mock-host.mjs';
import { createEntitlement } from '../src/entitlement.mjs';
import { httpJson, connect } from './lib/wsclient.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

console.log('\n远程门接线（订阅 → 网关放行）\n');

/** 假权益内核：只验接线，不重复验签。 */
function storeOf(tier) {
  const base = {
    tier,
    status: tier === 'pro' ? 'active' : 'none',
    productId: tier === 'pro' ? 'com.yelter.dshmobile.pro.yearly' : null,
    expiresAt: tier === 'pro' ? '2027-11-25T00:00:00Z' : null,
    graceUntil: null,
    environment: tier === 'pro' ? 'Production' : null,
    updatedAt: '2026-11-25T00:00:00Z',
    remoteAllowed: tier === 'pro',
  };
  let snap = base;
  return {
    snapshot: () => snap,
    ingest: (jws) => {
      if (!jws) throw Object.assign(new Error('缺少 jws'), { code: 4400 });
      snap = { ...base, tier: 'pro', status: 'active', remoteAllowed: true };
      return snap;
    },
    clear: () => { snap = { ...base, tier: 'free', status: 'none', remoteAllowed: false }; return snap; },
  };
}

async function boot({ port, remoteGate, tier }) {
  const gw = await createGateway({
    host: createMockHost({}),
    port,
    dev: true,
    remoteGate,
    entitlement: storeOf(tier),
  });
  await gw.start();
  const issued = gw.pairing.issueCode({ deviceName: '订阅测试' });
  const device = gw.pairing.redeem({ code: issued.code, installId: `ins_${port}`, deviceName: '订阅测试' });
  return {
    gw,
    token: device.deviceToken,
    wsProtocols: () => ['dsh.v1', `ticket.${gw.tickets.issue(device.deviceId).ticket}`],
  };
}

const REMOTE = { 'cf-connecting-ip': '203.0.113.7', 'cf-ray': '8a1b2c3d4e5f-LAX' };

// ── 门开（enforce）+ 免费用户 ─────────────────────────────────────────────
{
  const { gw, token, wsProtocols } = await boot({ port: 3392, remoteGate: 'enforce', tier: 'free' });
  try {
    const lan = await httpJson({ port: 3392, path: '/mobile/v1/tasks', token });
    check('局域网请求照常 200（无权益也放行）', lan.status === 200, `status=${lan.status}`);

    const remote = await httpJson({ port: 3392, path: '/mobile/v1/tasks', token, headers: REMOTE });
    check('远程无 Pro → 402', remote.status === 402, `status=${remote.status}`);
    check('远程无 Pro → code 4030', remote.body?.error?.code === 4030, JSON.stringify(remote.body));
    check('远程无 Pro → 文案可读（不是"连不上"）',
      String(remote.body?.error?.message || '').includes('远程'), remote.body?.error?.message);

    const health = await httpJson({ port: 3392, path: '/mobile/v1/health', headers: REMOTE });
    check('豁免：远程也能取 health', health.status === 200, `status=${health.status}`);

    const host = await httpJson({ port: 3392, path: '/mobile/v1/host', token, headers: REMOTE });
    check('豁免：远程也能取 host（App 要据此判通道）', host.status === 200, `status=${host.status}`);

    const ent = await httpJson({ port: 3392, path: '/mobile/v1/entitlement', token, headers: REMOTE });
    check('豁免：远程可读 /entitlement', ent.status === 200, `status=${ent.status}`);
    check('快照标明这是远程请求且未放行',
      ent.body?.remote?.request === 'remote' && ent.body?.remote?.allowed === false, JSON.stringify(ent.body?.remote));

    const post = await httpJson({ port: 3392, method: 'POST', path: '/mobile/v1/entitlement', token, body: { jws: 'x.y.z' }, headers: REMOTE });
    check('远程可提交交易（否则永远解不了锁）', post.status === 200, `status=${post.status}`);
    check('提交后远程放行', (await httpJson({ port: 3392, path: '/mobile/v1/tasks', token, headers: REMOTE })).status === 200);

    const clear = await httpJson({ port: 3392, method: 'POST', path: '/mobile/v1/entitlement/clear', token });
    check('清缓存后回到 402', (await httpJson({ port: 3392, path: '/mobile/v1/tasks', token, headers: REMOTE })).status === 402);
    check('清缓存接口自身可用', clear.status === 200, `status=${clear.status}`);

    // WS 侧同一道门：REST 拦住了、实时通道却放行，等于把绕过路径留在原地
    let remoteWsStatus = 0;
    try {
      await connect({ port: 3392, path: '/ws/mobile', protocols: wsProtocols(), headers: REMOTE });
    } catch (err) { remoteWsStatus = err.status || 0; }
    check('远程无 Pro → WS 升级被拒 402', remoteWsStatus === 402, `status=${remoteWsStatus}`);

    const lanWs = await connect({ port: 3392, path: '/ws/mobile', protocols: wsProtocols() });
    check('局域网 WS 照常升级', Boolean(lanWs), 'connect 未返回客户端');
    lanWs.close?.();
  } finally {
    await gw.stop();
  }
}

// ── 门开（enforce）+ Pro 用户 ─────────────────────────────────────────────
{
  const { gw, token, wsProtocols } = await boot({ port: 3393, remoteGate: 'enforce', tier: 'pro' });
  try {
    const remote = await httpJson({ port: 3393, path: '/mobile/v1/tasks', token, headers: REMOTE });
    check('远程有 Pro → 200', remote.status === 200, `status=${remote.status}`);
    check('快照标明远程已放行',
      (await httpJson({ port: 3393, path: '/mobile/v1/entitlement', token, headers: REMOTE })).body?.remote?.allowed === true);
    const ws = await connect({ port: 3393, path: '/ws/mobile', protocols: wsProtocols(), headers: REMOTE });
    check('远程有 Pro → WS 可升级', Boolean(ws), 'connect 未返回客户端');
    ws.close?.();
  } finally {
    await gw.stop();
  }
}

// ── 门关（off，默认）+ 免费用户 ───────────────────────────────────────────
{
  const { gw, token } = await boot({ port: 3394, remoteGate: 'off', tier: 'free' });
  try {
    const remote = await httpJson({ port: 3394, path: '/mobile/v1/tasks', token, headers: REMOTE });
    check('门关着：远程照样 200（灰度期不打断旧客户端）', remote.status === 200, `status=${remote.status}`);
    const ent = await httpJson({ port: 3394, path: '/mobile/v1/entitlement', token, headers: REMOTE });
    check('门关着：快照仍如实汇报 gate=off', ent.body?.remote?.gate === 'off', JSON.stringify(ent.body?.remote));
  } finally {
    await gw.stop();
  }
}

// ── 参数与鉴权 ────────────────────────────────────────────────────────────
{
  const { gw, token } = await boot({ port: 3395, remoteGate: 'enforce', tier: 'free' });
  try {
    const noAuth = await httpJson({ port: 3395, path: '/mobile/v1/entitlement' });
    check('未带令牌 → 401/4001', noAuth.status === 401 && noAuth.body?.error?.code === 4001, `status=${noAuth.status}`);
    const noJws = await httpJson({ port: 3395, method: 'POST', path: '/mobile/v1/entitlement', token, body: {} });
    check('缺 jws → 4400', noJws.status === 400 && noJws.body?.error?.code === 4400, JSON.stringify(noJws.body));
  } finally {
    await gw.stop();
  }
}

// ── 开发机白名单（devDevices）：不买也能全功能，但只限这台 ────────────────
{
  const devList = [];
  const stateFile = path.join(os.tmpdir(), `dsh-dev-ent-${process.pid}.json`);
  const gw = await createGateway({
    host: createMockHost({}),
    port: 3396,
    dev: true,
    remoteGate: 'enforce',
    devDevices: () => devList,
    // 真内核：白名单逻辑在它里面，不能像上面那样注入假 store
    entitlement: createEntitlement({ file: stateFile, devDevices: () => devList }),
  });
  await gw.start();
  const mine = gw.pairing.redeem({
    code: gw.pairing.issueCode({ deviceName: '开发机' }).code,
    installId: 'ins_dev0001',
    deviceName: '开发机',
  });
  const other = gw.pairing.redeem({
    code: gw.pairing.issueCode({ deviceName: '另一台' }).code,
    installId: 'ins_other0001',
    deviceName: '另一台',
  });
  const protocolsOf = (deviceId) => ['dsh.v1', `ticket.${gw.tickets.issue(deviceId).ticket}`];

  try {
    const before = await httpJson({ port: 3396, path: '/mobile/v1/tasks', token: mine.deviceToken, headers: REMOTE });
    check('未加白名单：远程仍 402（功能默认关闭）', before.status === 402, `status=${before.status}`);

    devList.push(mine.deviceId);
    const after = await httpJson({ port: 3396, path: '/mobile/v1/tasks', token: mine.deviceToken, headers: REMOTE });
    check('加白名单：这台设备远程 200', after.status === 200, `status=${after.status}`);

    const ent = await httpJson({ port: 3396, path: '/mobile/v1/entitlement', token: mine.deviceToken, headers: REMOTE });
    check('白名单快照：devBypass=true', ent.body?.devBypass === true, JSON.stringify(ent.body));
    check('白名单快照：复用 lifetime（旧客户端也认，不会显示"未订阅"）',
      ent.body?.status === 'lifetime' && ent.body?.tier === 'pro', JSON.stringify(ent.body));
    check('白名单快照：远程 allowed=true', ent.body?.remote?.allowed === true, JSON.stringify(ent.body?.remote));

    const otherRemote = await httpJson({ port: 3396, path: '/mobile/v1/tasks', token: other.deviceToken, headers: REMOTE });
    check('白名单不外溢：另一台设备仍然 402', otherRemote.status === 402, `status=${otherRemote.status}`);

    let devWs = null;
    try {
      devWs = await connect({ port: 3396, path: '/ws/mobile', protocols: protocolsOf(mine.deviceId), headers: REMOTE });
    } catch (err) { devWs = null; }
    check('白名单：远程 WS 可升级（票据只读判定，未被门禁烧掉）', Boolean(devWs), 'connect 失败');
    devWs?.close?.();

    let otherWsStatus = 0;
    try {
      await connect({ port: 3396, path: '/ws/mobile', protocols: protocolsOf(other.deviceId), headers: REMOTE });
    } catch (err) { otherWsStatus = err.status || 0; }
    check('白名单不外溢：另一台 WS 仍 402', otherWsStatus === 402, `status=${otherWsStatus}`);

    // installId 命中：换 deviceId（重配对）也不失效
    devList.length = 0;
    devList.push('ins_dev0001');
    check('按 installId 认（重配对后不用改白名单）',
      (await httpJson({ port: 3396, path: '/mobile/v1/tasks', token: mine.deviceToken, headers: REMOTE })).status === 200);

    devList.length = 0;
    const revoked = await httpJson({ port: 3396, path: '/mobile/v1/tasks', token: mine.deviceToken, headers: REMOTE });
    check('撤掉白名单立即恢复 402（无需重启）', revoked.status === 402, `status=${revoked.status}`);

    check('白名单不落盘：entitlement.json 里没有 dev 痕迹',
      !fs.existsSync(stateFile) || !fs.readFileSync(stateFile, 'utf8').includes('Dev'),
      fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf8') : '(文件不存在)');
  } finally {
    await gw.stop();
    fs.rmSync(stateFile, { force: true });
  }
}

console.log(`\n结果：${pass} 通过 / ${failures.length} 失败\n`);
if (failures.length) process.exitCode = 1;
