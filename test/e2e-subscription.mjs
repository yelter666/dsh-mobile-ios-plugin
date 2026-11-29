// test/e2e-subscription.mjs — 订阅四条路径的端到端回归（P5）
//
// 与 `test/gateway-entitlement.mjs` 的分工：那一套用假权益内核验"接线"，
// 这一套用**真权益内核 + 真证书链 + 真 HTTP**，走完整的四段旅程：
//
//   1. 未订阅：局域网照常可用，远程 402/4030；
//   2. 7 天试用：上送试用期交易 → 远程立刻可用（试用即全功能，不是"远程额度"）；
//   3. 试用到期：上送过期交易 → 远程回落 402（不静默降级，App 据此弹订阅页）；
//   4. 宽限期与续订：刚过期 + 声明 grace → 仍可用；续费成功后回到 active；
//   5. 买断：一次性交易 → lifetime，永不过期；
//   6. 清账：POST /entitlement/clear → 远程立刻回落。
//
// 造链方式与 `test/entitlement.mjs` 一致：openssl 现场生成 root → intermediate → leaf，
// 用 leaf 私钥签真 JWS。网关侧换成"只信这条自造根"（rootPins 注入），
// 这样既能测通验签路径，又不会因为拿不到 Apple 生产密钥而测不了。

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { createGateway } from '../src/server.mjs';
import { createMockHost } from '../src/adapter/mock-host.mjs';
import { createEntitlement, DEFAULT_PRODUCTS } from '../src/entitlement.mjs';
import { httpJson } from './lib/wsclient.mjs';

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

console.log('\n订阅端到端：局域网 / 试用 / 到期 / 宽限 / 续订 / 买断\n');

// ── 造一条真的三级证书链 ────────────────────────────────────────────────────
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-e2e-'));
const p = (name) => path.join(dir, name);
const run = (cmd, args) => execFileSync(cmd, args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
const write = (name, text) => fs.writeFileSync(p(name), text);

run('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:secp384r1',
  '-nodes', '-keyout', 'root.key', '-out', 'root.pem', '-days', '3650',
  '-subj', '/CN=Test Root CA/O=Test', '-sha384',
  '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign']);
write('int.ext', 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n');
run('openssl', ['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
  '-nodes', '-keyout', 'int.key', '-out', 'int.csr', '-subj', '/CN=Test Intermediate CA/O=Test']);
run('openssl', ['x509', '-req', '-in', 'int.csr', '-CA', 'root.pem', '-CAkey', 'root.key',
  '-CAcreateserial', '-days', '2000', '-sha384', '-extfile', 'int.ext', '-out', 'int.pem']);
run('openssl', ['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
  '-nodes', '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=Test Leaf/O=Test']);
run('openssl', ['x509', '-req', '-in', 'leaf.csr', '-CA', 'int.pem', '-CAkey', 'int.key',
  '-CAcreateserial', '-days', '400', '-sha256', '-out', 'leaf.pem']);

const der = (name) => execFileSync('openssl', ['x509', '-in', p(name), '-outform', 'der'],
  { stdio: ['ignore', 'pipe', 'pipe'] });
const b64 = (name) => der(name).toString('base64');
const x5c = [b64('leaf.pem'), b64('int.pem'), b64('root.pem')];
const rootPin = crypto.createHash('sha256').update(der('root.pem')).digest('hex').toUpperCase();
const leafKey = fs.readFileSync(p('leaf.key'), 'utf8');

function signJws(payload) {
  const h = Buffer.from(JSON.stringify({ alg: 'ES256', x5c })).toString('base64url');
  const b = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.sign('sha256', Buffer.from(`${h}.${b}`), { key: leafKey, dsaEncoding: 'ieee-p1363' });
  return `${h}.${b}.${sig.toString('base64url')}`;
}

// 时钟锚在"此刻稍后"：证书刚生成，notBefore 就是现在，写死过去会让正例全部卡住。
const NOW = Date.now() + 60_000;
const DAY = 86_400_000;
// 时钟可推进：试用/订阅到期是**时间流逝**，不是"再上送一条更早过期的交易"。
// 用固定时钟会让"只升不降"的正确行为反而看起来像 bug（旧结论确实更有利）。
let nowMs = NOW;
const clock = () => nowMs;

let txSeq = 2_000_000_000_000_000;
function transaction(overrides = {}) {
  txSeq += 1;
  return {
    bundleId: 'com.yelter.dshmobile',
    environment: 'Production',
    originalTransactionId: '2000000000000001',
    transactionId: String(txSeq),
    type: 'Auto-Renewable Subscription',
    productId: DEFAULT_PRODUCTS.monthly,
    purchaseDate: NOW - DAY,
    ...overrides,
  };
}

// ── 起网关（真权益内核）────────────────────────────────────────────────────
const PORT = 3396;
const entitlement = createEntitlement({ rootPins: [rootPin], clock, graceDays: 16 });
const gw = await createGateway({
  host: createMockHost({}),
  port: PORT,
  dev: true,
  remoteGate: 'enforce',
  entitlement,
  graceDays: 16,
});
await gw.start();

const issued = gw.pairing.issueCode({ deviceName: '端到端' });
const device = gw.pairing.redeem({ code: issued.code, installId: 'ins_e2e', deviceName: '端到端' });
const token = device.deviceToken;

const REMOTE = { 'cf-connecting-ip': '203.0.113.9', 'cf-ray': '8a1b2c3d4e5f-LAX' };
const api = (method, rest, body, headers) =>
  httpJson({ port: PORT, method, path: `/mobile/v1${rest}`, token, body, headers });

try {
  // ── 1. 未订阅 ────────────────────────────────────────────────────────────
  console.log('① 未订阅：局域网免费，远程要付费');
  {
    const lan = await api('GET', '/tasks');
    check('局域网请求照常 200', lan.status === 200, `status=${lan.status}`);

    const remote = await api('GET', '/tasks', undefined, REMOTE);
    check('远程请求被拦 → 402', remote.status === 402, `status=${remote.status}`);
    check('错误码是 4030（付费语义，不是"连不上"）',
      remote.body?.error?.code === 4030, JSON.stringify(remote.body?.error));

    const self = await api('GET', '/entitlement', undefined, REMOTE);
    check('远程也能读 /entitlement（App 弹订阅页的依据）', self.status === 200, `status=${self.status}`);
    check('快照明确写着"这次请求被拦"', self.body?.remote?.allowed === false);
    check('快照 tier 是 free', self.body?.tier === 'free', self.body?.tier);
  }

  // ── 2. 7 天试用 ──────────────────────────────────────────────────────────
  console.log('② 7 天试用：上送试用期交易 → 远程立刻可用');
  {
    const trialEndsIn = NOW + 7 * DAY - 60_000;
    const trialTx = transaction({
      offerType: 1,
      productId: DEFAULT_PRODUCTS.yearly,
      expiresDate: new Date(trialEndsIn).toISOString(),
    });
    const res = await api('POST', '/entitlement', { jws: signJws(trialTx), renewalState: 'active' });
    check('上送成功', res.status === 200, `status=${res.status} ${res.text.slice(0, 120)}`);
    check('状态是 trial', res.body?.status === 'trial', res.body?.status);
    check('试用期就解锁远程', res.body?.remoteAllowed === true);

    const remote = await api('GET', '/tasks', undefined, REMOTE);
    check('试用中远程请求 200（试用即全功能，没有"远程额度"这回事）',
      remote.status === 200, `status=${remote.status}`);
  }

  // ── 3. 试用到期 ──────────────────────────────────────────────────────────
  console.log('③ 试用到期：不是静默失效，而是明确的 402');
  {
    // 时间往前走 7 天：同一条交易，网关读取时就该降级
    nowMs = NOW + 7 * DAY + 3_600_000;
    const snap = await api('GET', '/entitlement', undefined, REMOTE);
    check('到期后快照归约为 expired', snap.body?.status === 'expired', snap.body?.status);
    check('远程权益收回', snap.body?.remoteAllowed === false);

    const remote = await api('GET', '/tasks', undefined, REMOTE);
    check('远程请求回到 402', remote.status === 402, `status=${remote.status}`);
    check('错误码仍是 4030', remote.body?.error?.code === 4030, JSON.stringify(remote.body?.error));

    const lan = await api('GET', '/tasks');
    check('局域网仍然 200（到期不影响同 Wi-Fi）', lan.status === 200, `status=${lan.status}`);
  }

  // ── 4. 宽限期与续订 ──────────────────────────────────────────────────────
  console.log('④ 宽限期 16 天：扣费失败不立刻断，续上就恢复');
  {
    // 同一笔已过期的交易再上送一次，声明"扣费重试中"：落在 16 天窗口内就该继续给 Pro
    const graceTx = transaction({
      offerType: 1,
      productId: DEFAULT_PRODUCTS.yearly,
      expiresDate: new Date(NOW + 7 * DAY - 60_000).toISOString(),
    });
    const res = await api('POST', '/entitlement', { jws: signJws(graceTx), renewalState: 'grace' });
    check('宽限期状态是 grace', res.body?.status === 'grace', res.body?.status);
    check('宽限期内远程可用', res.body?.remoteAllowed === true);
    check('宽限截止 = 到期 + 16 天',
      res.body?.graceUntil === new Date(NOW + 7 * DAY - 60_000 + 16 * DAY).toISOString(),
      res.body?.graceUntil);

    const remote = await api('GET', '/tasks', undefined, REMOTE);
    check('宽限期内远程 200', remote.status === 200, `status=${remote.status}`);

    // 再推进 20 天：超出网关自己的 16 天上限，客户端再怎么声明也不作数
    nowMs = NOW + 7 * DAY + 20 * DAY;
    const late = await api('POST', '/entitlement', { jws: signJws(graceTx), renewalState: 'grace' });
    check('超出 16 天后声明 grace 也不给 Pro', late.body?.status === 'expired', late.body?.status);
    check('超出后远程回落', late.body?.remoteAllowed === false);
    check('远程请求 402', (await api('GET', '/tasks', undefined, REMOTE)).status === 402);

    // 续费成功：新交易到期时间更晚 → 覆盖旧结论
    const renewed = transaction({
      productId: DEFAULT_PRODUCTS.monthly,
      purchaseDate: nowMs,
      expiresDate: new Date(nowMs + 30 * DAY).toISOString(),
    });
    const res2 = await api('POST', '/entitlement', { jws: signJws(renewed), renewalState: 'active' });
    check('续费后状态回到 active', res2.body?.status === 'active', res2.body?.status);
    check('续费后到期时间后移',
      res2.body?.expiresAt === new Date(nowMs + 30 * DAY).toISOString(), res2.body?.expiresAt);
    check('续费后远程可用', res2.body?.remoteAllowed === true);
    check('远程请求 200', (await api('GET', '/tasks', undefined, REMOTE)).status === 200);
  }

  // ── 5. 买断 ──────────────────────────────────────────────────────────────
  console.log('⑤ 永久买断：一次付清，不再有到期时间');
  {
    const lifetimeTx = transaction({
      type: 'Non-Consumable',
      productId: DEFAULT_PRODUCTS.lifetime,
      expiresDate: undefined,
    });
    const res = await api('POST', '/entitlement', { jws: signJws(lifetimeTx), renewalState: 'active' });
    check('状态是 lifetime', res.body?.status === 'lifetime', res.body?.status);
    check('买断没有到期时间', res.body?.expiresAt == null, String(res.body?.expiresAt));

    const remote = await api('GET', '/tasks', undefined, REMOTE);
    check('买断后远程 200', remote.status === 200, `status=${remote.status}`);

    // 之后再来一条过期订阅，不能把买断降级
    const after = transaction({
      productId: DEFAULT_PRODUCTS.monthly,
      purchaseDate: NOW - 90 * DAY,
      expiresDate: new Date(NOW - 60 * DAY).toISOString(),
    });
    const res2 = await api('POST', '/entitlement', { jws: signJws(after), renewalState: 'active' });
    check('买断不被后续过期订阅降级', res2.body?.status === 'lifetime', res2.body?.status);
  }

  // ── 6. 清账 ──────────────────────────────────────────────────────────────
  console.log('⑥ 清掉记账：远程立刻回落，局域网不受影响');
  {
    const cleared = await api('POST', '/entitlement/clear');
    check('清账接口可用', cleared.status === 200, `status=${cleared.status}`);
    check('清账后 tier 回到 free', cleared.body?.tier === 'free', cleared.body?.tier);

    const remote = await api('GET', '/tasks', undefined, REMOTE);
    check('清账后远程 402', remote.status === 402, `status=${remote.status}`);
    const lan = await api('GET', '/tasks');
    check('清账后局域网仍 200', lan.status === 200, `status=${lan.status}`);
  }

  // ── 7. 坏凭据 ────────────────────────────────────────────────────────────
  console.log('⑦ 坏凭据：4031（要重新同步，不是要付费）');
  {
    const good = signJws(transaction({ expiresDate: new Date(NOW + 5 * DAY).toISOString() }));
    const parts = good.split('.');
    // 改掉一个字符：签名必然对不上
    const tampered = `${parts[0]}.${parts[1]}.${parts[2].slice(0, -2)}AA`;
    const res = await api('POST', '/entitlement', { jws: tampered });
    check('签名被改 → 4031', res.body?.error?.code === 4031, JSON.stringify(res.body?.error));
    check('HTTP 状态是 4xx（不是 5xx，客户端不会当成主机故障）',
      res.status >= 400 && res.status < 500, `status=${res.status}`);
  }
} finally {
  await gw.stop();
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('\n' + '─'.repeat(56));
console.log(`订阅端到端：${pass} 通过 / ${failures.length} 失败`);
if (failures.length) {
  console.log('\n失败项：');
  for (const f of failures) console.log(`  · ${f}`);
  process.exit(1);
}
