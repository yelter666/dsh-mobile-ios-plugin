// test/pairing-limit.mjs — 手机连接上限（5180）与权益驱动上限
// 覆盖：满员拒绝而非挤掉最旧、同一 installId 重配不占新位、上限随权益变化、
// 读盘时按新上限回收历史积压。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PairingService } from '../src/pairing.mjs';
import { ERRORS } from '../src/protocol.mjs';

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

const pairOnce = (svc, installId) => {
  const { code } = svc.issueCode({ deviceName: `Phone ${installId}` });
  return svc.redeem({ code, installId, deviceName: `Phone ${installId}` });
};

// ---- 1. 免费档上限 2：第 3 台被拒 ----
{
  const svc = new PairingService({ log: () => {}, maxDevices: 2 });
  const a = pairOnce(svc, 'ins_a');
  const b = pairOnce(svc, 'ins_b');
  check('前两台配对成功', Boolean(a.deviceToken && b.deviceToken));
  check('maxDevices 读权益值 2', svc.maxDevices === 2, String(svc.maxDevices));

  let err = null;
  try { pairOnce(svc, 'ins_c'); } catch (e) { err = e; }
  check('第 3 台 → 5180', err?.code === 5180, String(err?.code));
  check('5180 带 limit/activeDevices', err?.extra?.limit === 2 && err?.extra?.activeDevices === 2,
    JSON.stringify(err?.extra));
  check('5180 已登记 HTTP 409 且不重试', ERRORS[5180]?.http === 409 && ERRORS[5180]?.retry === false);
  check('被拒后前两台仍有效（不再静默挤掉最旧）',
    svc.listDevices().length === 2
    && svc.listDevices().every((d) => !d.revoked),
    JSON.stringify(svc.listDevices().map((d) => ({ id: d.deviceId, r: d.revoked }))));

  // ---- 2. 同一 installId 重配：换凭证，不占新位 ----
  const again = pairOnce(svc, 'ins_a');
  check('满员时同一 installId 重配成功（覆盖旧记录）', Boolean(again.deviceToken));
  check('重配后仍是 2 台', svc.listDevices().length === 2, String(svc.listDevices().length));
}

// ---- 3. 上限随权益变化：升到 5 后第 3 台可入 ----
{
  let limit = 2;
  const svc = new PairingService({ log: () => {}, maxDevices: () => limit });
  pairOnce(svc, 'ins_a');
  pairOnce(svc, 'ins_b');
  let err = null;
  try { pairOnce(svc, 'ins_c'); } catch (e) { err = e; }
  check('动态上限 2 时仍拒绝', err?.code === 5180);
  limit = 5; // 模拟订阅 Pro 生效
  check('权益变化后 maxDevices 立即变 5', svc.maxDevices === 5, String(svc.maxDevices));
  const c = pairOnce(svc, 'ins_c');
  check('Pro 上限 5 时第 3 台可配对', Boolean(c.deviceToken));
  check('此时共 3 台', svc.listDevices().length === 3, String(svc.listDevices().length));
  // 上限回落到 2（订阅过期）也不应该踢人；只在读盘回收时处理
  limit = 2;
  check('上限回落不主动撤销已绑定设备', svc.listDevices().length === 3, String(svc.listDevices().length));
}

// ---- 4. 上限函数抛错时退回兜底 5，不炸（2026-12-17 兜底统一 5 台）----
{
  const svc = new PairingService({ log: () => {}, maxDevices: () => { throw new Error('boom'); } });
  check('权益 getter 抛错时退回兜底 5', svc.maxDevices === 5, String(svc.maxDevices));
}

// ---- 5. 读盘按新上限回收历史积压（升级路径） ----
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-limit-'));
  const file = path.join(dir, 'devices.json');
  const unlimited = new PairingService({ log: () => {}, file, maxDevices: 99 });
  for (const id of ['a', 'b', 'c', 'd', 'e']) pairOnce(unlimited, `ins_${id}`);
  check('落盘 5 台', JSON.parse(fs.readFileSync(file, 'utf8')).devices.length === 5);

  const limited = new PairingService({ log: () => {}, file, maxDevices: 2 });
  const active = limited.listDevices().filter((d) => !d.revoked);
  check('以 2 台上限重启后只保留最新 2 台活跃', active.length === 2, String(active.length));
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(`\n结果：${pass} 通过 / ${failures.length} 失败`);
if (failures.length) process.exit(1);
