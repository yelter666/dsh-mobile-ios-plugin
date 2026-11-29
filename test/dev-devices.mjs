// test/dev-devices.mjs — 开发机白名单取值（文件 / env / config）
//
// 这条通路「不靠收据就给 Pro」，所以取值逻辑要当成安全代码测：
//   · 只收长得像设备号的值（手写配置里的注释、空行、模板残留必须被丢掉）；
//   · 文件坏了、读不到、字段类型不对 → 一律空表（宁可少豁免，不可多放行）；
//   · 文件改了要能热生效（不重启桌面端）。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDevDeviceSource, normalizeDevDevices } from '../src/dev-devices.mjs';

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

console.log('\n开发机白名单取值\n');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-devdev-'));
const file = path.join(dir, 'dev-devices.json');
const write = (text) => fs.writeFileSync(file, text);

// ── 归一化 ────────────────────────────────────────────────────────────────
{
  const uuid = '2390C44B-BB64-49D3-8157-85729A787F55';
  const list = normalizeDevDevices([
    'dev_abcd1234', ' ins_beef5678 ', '', 'hello', 'dev_', null, 42, 'ins_',
    '// 注释', 'dev_abcd1234', uuid, '2390C44B-BB64',
  ]);
  check('只留合法设备号（含裸 UUID 形态的 installId）',
    JSON.stringify(list) === JSON.stringify(['dev_abcd1234', 'ins_beef5678', uuid]), JSON.stringify(list));
  check('非数组输入 → 空表', normalizeDevDevices('dev_abcd1234').length === 0);
  check('null → 空表', normalizeDevDevices(null).length === 0);
}

// ── 环境变量 ──────────────────────────────────────────────────────────────
{
  const src = createDevDeviceSource({ env: { DSH_DEV_DEVICES: 'dev_aaaa1111, ins_bbbb2222' } });
  check('env 逗号分隔可解析', src().length === 2, JSON.stringify(src()));
  const blank = createDevDeviceSource({ env: { DSH_DEV_DEVICES: '' } });
  check('env 为空 → 空表', blank().length === 0);
}

// ── 文件读取 + 热生效 ─────────────────────────────────────────────────────
{
  let clock = 0;
  write(JSON.stringify({ version: 1, devices: ['dev_cccc3333'] }));
  const src = createDevDeviceSource({
    file, env: {}, log: () => {}, refreshMs: 0, now: () => (clock += 1000),
  });
  check('读到文件里的设备', JSON.stringify(src()) === JSON.stringify(['dev_cccc3333']), JSON.stringify(src()));

  // 同一 mtime 不重复解析（用 stat 的 mtime 判定），内容变了要能重新读
  write(JSON.stringify({ version: 1, devices: ['dev_dddd4444'] }));
  check('文件改动后热生效（不重启）', JSON.stringify(src()) === JSON.stringify(['dev_dddd4444']), JSON.stringify(src()));
}

// ── 坏配置一律不豁免 ──────────────────────────────────────────────────────
{
  write('{ 这不是 JSON');
  const src = createDevDeviceSource({ file, env: {}, log: () => {}, refreshMs: 0 });
  check('JSON 坏了 → 空表而不是抛错', src().length === 0);

  write(JSON.stringify({ version: 1, devices: 'dev_abcd1234' }));
  check('devices 类型不对 → 空表', createDevDeviceSource({ file, env: {}, refreshMs: 0 })().length === 0);

  check('文件不存在 → 空表',
    createDevDeviceSource({ file: path.join(dir, 'nope.json'), env: {}, refreshMs: 0 })().length === 0);
}

// ── 合并与去重 ────────────────────────────────────────────────────────────
{
  write(JSON.stringify({ version: 1, devices: ['dev_eeee5555', 'dev_ffff6666'] }));
  const src = createDevDeviceSource({
    file,
    env: { DSH_DEV_DEVICES: 'dev_ffff6666' },
    extra: ['dev_eeee5555', 'ins_gggg7777'],
    refreshMs: 0,
  });
  const got = src().sort();
  check('三处来源合并去重', JSON.stringify(got) === JSON.stringify(['dev_eeee5555', 'dev_ffff6666', 'ins_gggg7777']), JSON.stringify(got));
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n结果：${pass} 通过 / ${failures.length} 失败\n`);
if (failures.length) process.exitCode = 1;
