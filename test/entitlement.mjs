// test/entitlement.mjs — 订阅权益内核回归
//
// 验签这条链最怕"看起来通过"：随便签一条链、随便填个 bundleId，都能骗过只验签名的实现。
// 因此这里用 openssl 现场造一条真的三级证书链（root → intermediate → leaf），
// 再用 leaf 私钥签真 JWS，逐条断言：
//   · 正例：订阅 / 试用 / 宽限 / 买断 四种交易都能归约成正确结论；
//   · 负例：换 Bundle ID、换环境、改载荷、换根，必须全部拒绝（4031）；
//   · 状态：只升不降、落盘可重读、文件损坏能自愈。

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createEntitlement, APPLE_ROOT_CA_G3_SHA256, DEFAULT_PRODUCTS } from '../src/entitlement.mjs';

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

console.log('\n订阅权益内核（验签 / 归约 / 落盘）\n');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ent-'));
const p = (name) => path.join(dir, name);
const run = (cmd, args) => execFileSync(cmd, args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
const write = (name, text) => fs.writeFileSync(p(name), text);

// ── 造链：root(P-384) → intermediate(P-256) → leaf(P-256) ──────────────────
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

const der = (name) => execFileSync('openssl', ['x509', '-in', p(name), '-outform', 'der'], { stdio: ['ignore', 'pipe', 'pipe'] });
const b64 = (name) => der(name).toString('base64');
const x5c = [b64('leaf.pem'), b64('int.pem'), b64('root.pem')];
const rootPin = crypto.createHash('sha256').update(der('root.pem')).digest('hex').toUpperCase();
const leafKey = fs.readFileSync(p('leaf.key'), 'utf8');

/** 用 leaf 私钥签一条真 JWS（ES256 = raw R||S，不是 DER）。 */
function signJws(payload, { header = {}, key = leafKey, chain = x5c } = {}) {
  const h = Buffer.from(JSON.stringify({ alg: 'ES256', x5c: chain, ...header })).toString('base64url');
  const b = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.sign('sha256', Buffer.from(`${h}.${b}`), { key, dsaEncoding: 'ieee-p1363' });
  return `${h}.${b}.${sig.toString('base64url')}`;
}

// 时钟锚在"此刻稍后"：证书是刚生成的，notBefore 就是当前时刻，
// 写死一个过去的时间会让正例全部卡在"证书还没生效"上。
const NOW = Date.now() + 60_000;
const clock = () => NOW;
const DAY = 86_400_000;
const baseTx = {
  bundleId: 'com.yelter.dshmobile',
  environment: 'Production',
  originalTransactionId: '2000000000000001',
  transactionId: '2000000000000002',
  type: 'Auto-Renewable Subscription',
  productId: DEFAULT_PRODUCTS.yearly,
  purchaseDate: NOW - 30 * DAY,
};

console.log('证书链锚点');
check('Apple Root CA G3 指纹常量是 64 位十六进制', /^[0-9A-F]{64}$/.test(APPLE_ROOT_CA_G3_SHA256));
check('假根指纹与 Apple 根不同（测试不会误命中真实锚）', rootPin !== APPLE_ROOT_CA_G3_SHA256);

console.log('\n正例：四种交易');
{
  const store = createEntitlement({ rootPins: [rootPin], clock });
  const snap = store.ingest(signJws({ ...baseTx, expiresDate: NOW + 300 * DAY }));
  check('有效年付 → pro / active', snap.tier === 'pro' && snap.status === 'active', JSON.stringify(snap));
  check('有效年付 → 远程放行', snap.remoteAllowed === true);
  check('Pro → 手机连接上限 5 台（limits.maxPhones=5，2026-12-17 裁定统一）',
    snap.limits?.maxDesktops === 3 && snap.limits?.maxPhones === 5, JSON.stringify(snap.limits));
}
{
  const store = createEntitlement({ rootPins: [rootPin], clock });
  const snap = store.snapshot();
  check('免费 → 手机连接上限同为 5 台（2026-12-17 裁定，插件端不分免费/Pro）',
    snap.limits?.maxDesktops === 1 && snap.limits?.maxPhones === 5, JSON.stringify(snap.limits));
}
{
  const store = createEntitlement({ rootPins: [rootPin], clock, limits: { maxDesktops: 5, maxPhones: 2 } });
  const snap = store.snapshot();
  check('limits 可由配置覆盖（grandfather 老用户 5 台，方案 §9 D3）',
    snap.limits?.maxDesktops === 5, JSON.stringify(snap.limits));
}
{
  const store = createEntitlement({ rootPins: [rootPin], clock });
  const snap = store.ingest(signJws({ ...baseTx, offerType: 1, expiresDate: NOW + 5 * DAY }));
  check('7 天试用（offerType=1）→ trial', snap.status === 'trial' && snap.tier === 'pro', JSON.stringify(snap));
}
{
  const store = createEntitlement({ rootPins: [rootPin], clock });
  const snap = store.ingest(signJws({ ...baseTx, expiresDate: NOW - 2 * DAY }), { renewalState: 'grace' });
  check('过期 2 天 + 声明宽限 → pro / grace', snap.status === 'grace' && snap.remoteAllowed === true, JSON.stringify(snap));
  check('宽限期截止 = 到期 + 16 天', snap.graceUntil === new Date(NOW - 2 * DAY + 16 * DAY).toISOString(), snap.graceUntil);
}
{
  const store = createEntitlement({ rootPins: [rootPin], clock });
  const snap = store.ingest(signJws({ ...baseTx, expiresDate: NOW - 20 * DAY }), { renewalState: 'grace' });
  check('过期 20 天 + 声明宽限 → 仍降级为 free', snap.tier === 'free' && snap.status === 'expired', JSON.stringify(snap));
}
{
  const store = createEntitlement({ rootPins: [rootPin], clock });
  const snap = store.ingest(signJws({
    ...baseTx, type: 'Non-Consumable', productId: DEFAULT_PRODUCTS.lifetime, expiresDate: undefined,
  }));
  check('买断（无到期时间）→ lifetime / pro', snap.status === 'lifetime' && snap.remoteAllowed === true, JSON.stringify(snap));
}

console.log('\n负例：五类必须拒绝');
function rejects(name, token, opts = {}) {
  const store = createEntitlement({ rootPins: [rootPin], clock, ...opts });
  let code = 0;
  try { store.ingest(token); } catch (err) { code = err.code; }
  check(name, code === 4031, `code=${code}`);
}
rejects('别家 Bundle ID → 4031', signJws({ ...baseTx, bundleId: 'com.other.app', expiresDate: NOW + DAY }));
rejects('沙箱环境（生产只认 Production）→ 4031', signJws({ ...baseTx, environment: 'Sandbox', expiresDate: NOW + DAY }));
rejects('根证书不在白名单 → 4031', signJws({ ...baseTx, expiresDate: NOW + DAY }), { rootPins: [APPLE_ROOT_CA_G3_SHA256] });
rejects('载荷被改（签名对不上）→ 4031', (() => {
  const good = signJws({ ...baseTx, expiresDate: NOW + DAY });
  const [h, , s] = good.split('.');
  const forged = Buffer.from(JSON.stringify({ ...baseTx, expiresDate: NOW + 3650 * DAY })).toString('base64url');
  return `${h}.${forged}.${s}`;
})());
rejects('缺证书链 → 4031', (() => {
  const h = Buffer.from(JSON.stringify({ alg: 'ES256', x5c: [] })).toString('base64url');
  const b = Buffer.from(JSON.stringify({ ...baseTx, expiresDate: NOW + DAY })).toString('base64url');
  return `${h}.${b}.AAAA`;
})());

console.log('\n状态：只升不降 / 落盘 / 自愈');
{
  const store = createEntitlement({ rootPins: [rootPin], clock });
  store.ingest(signJws({ ...baseTx, expiresDate: NOW + 300 * DAY }));
  const snap = store.ingest(signJws({ ...baseTx, expiresDate: NOW + 3 * DAY }));
  check('重放较旧交易不覆盖有效期', snap.expiresAt === new Date(NOW + 300 * DAY).toISOString(), snap.expiresAt);
}
{
  const store = createEntitlement({ rootPins: [rootPin], clock });
  store.ingest(signJws({ ...baseTx, productId: DEFAULT_PRODUCTS.lifetime, type: 'Non-Consumable' }));
  const snap = store.ingest(signJws({ ...baseTx, expiresDate: NOW + DAY }));
  check('买断不被后续订阅交易降级', snap.status === 'lifetime', JSON.stringify(snap));
}
{
  const file = p('entitlement.json');
  const a = createEntitlement({ file, rootPins: [rootPin], clock });
  a.ingest(signJws({ ...baseTx, expiresDate: NOW + 30 * DAY }));
  const b = createEntitlement({ file, rootPins: [rootPin], clock });
  check('落盘后可被新实例读出同一结论', b.snapshot().tier === 'pro' && b.snapshot().expiresAt === a.snapshot().expiresAt);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  check('落盘不含 JWS 全文与原始交易号', !JSON.stringify(raw).includes('eyJ') && !JSON.stringify(raw).includes('2000000000000001'));
  check('落盘记录交易号哈希前缀', typeof raw.originalIdHash === 'string' && raw.originalIdHash.length === 16);
}
{
  const file = p('broken.json');
  fs.writeFileSync(file, '{not-json');
  const store = createEntitlement({ file, rootPins: [rootPin], clock });
  const snap = store.snapshot();
  const backups = fs.readdirSync(dir).filter((n) => n.startsWith('broken.json.corrupt-'));
  check('损坏状态文件 → 当没有权益', snap.tier === 'free' && snap.status === 'none', JSON.stringify(snap));
  check('损坏状态文件被备份而非丢弃', backups.length === 1, backups.join(','));
}
{
  const store = createEntitlement({ rootPins: [rootPin], clock });
  store.ingest(signJws({ ...baseTx, expiresDate: NOW + 2 * DAY }));
  const later = createEntitlement({ rootPins: [rootPin], clock: () => NOW + 3 * DAY });
  check('内存态到期即降级（不依赖写入时机）', later.snapshot().tier === 'free');
  check('同一实例跨过到期时间也会降级', (() => {
    const moving = createEntitlement({ rootPins: [rootPin], clock: () => NOW + 3 * DAY });
    moving.ingest(signJws({ ...baseTx, expiresDate: NOW + 2 * DAY }));
    return moving.snapshot().status === 'expired';
  })());
}

// ── 开发机白名单 ──────────────────────────────────────────────────────────
// 这是唯一「不靠收据也能拿到 Pro」的通路，安全边界必须逐条钉住：
// 只认设备、不落盘、撤掉立即失效、配置读坏时**不豁免**。
{
  const devFile = p('dev-ent.json');
  const list = ['dev_abcd1234'];
  const store = createEntitlement({ file: devFile, rootPins: [rootPin], clock, devDevices: () => list });

  const stranger = store.snapshot({ deviceId: 'dev_ffff9999' });
  check('未命中白名单：仍是 free', stranger.tier === 'free' && stranger.devBypass === false, JSON.stringify(stranger));
  check('无设备参数时按记账结论（门禁探测不带身份）', store.snapshot().tier === 'free');

  const dev = store.snapshot({ deviceId: 'dev_abcd1234' });
  check('命中白名单：按永久版处理', dev.tier === 'pro' && dev.status === 'lifetime', JSON.stringify(dev));
  check('命中白名单：带 devBypass 标记', dev.devBypass === true);
  check('命中白名单：远程放行', dev.remoteAllowed === true);
  check('命中白名单：不落盘（撤掉即失效，不留痕）', !fs.existsSync(devFile));

  list.push('ins_abcd1234');
  check('installId 也认（重配对换 deviceId 不失效）',
    store.snapshot({ deviceId: 'dev_zzz9999', installId: 'ins_abcd1234' }).devBypass === true);

  list.length = 0;
  check('撤掉白名单立即失效', store.snapshot({ deviceId: 'dev_abcd1234' }).tier === 'free');

  const broken = createEntitlement({
    rootPins: [rootPin], clock,
    devDevices: () => { throw new Error('读不到配置'); },
  });
  check('白名单来源抛错 → 按未配置处理（宁可少豁免，不可多放行）',
    broken.snapshot({ deviceId: 'dev_abcd1234' }).tier === 'free');

  // 开发机真的买了订阅：账照记（撤掉白名单后仍有真权益），但应答仍是 dev
  const paidFile = p('dev-paid.json');
  const paid = createEntitlement({ file: paidFile, rootPins: [rootPin], clock, devDevices: ['dev_real0001'] });
  paid.ingest(signJws({ ...baseTx, expiresDate: NOW + 2 * DAY }));
  check('开发机仍按 dev 应答（不被记账结论覆盖）',
    paid.snapshot({ deviceId: 'dev_real0001' }).devBypass === true);
  check('但真权益已经记账（撤白名单后仍能用）',
    fs.existsSync(paidFile) && JSON.parse(fs.readFileSync(paidFile, 'utf8')).tier === 'pro');
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n结果：${pass} 通过 / ${failures.length} 失败\n`);
if (failures.length) process.exitCode = 1;
