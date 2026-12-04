// test/instance-id.mjs — 本机实例标识：稳定、唯一、不依赖机器名
//
// 背景（2026-12-04）：cordis 宿主过去对所有机器都上报 `host_cordis`。
// 手机端拿 `hostId` 当「我的电脑」列表主键，于是第二台电脑扫码会被当成
// 第一台：名字和地址被替换，列表永远只有一条（真机复现过）。
//
// 这里锁四件事：
//   1. `hostId` 形态合法且只由实例标识决定（纯函数，可解释）；
//   2. 同一台机器多次启动 → 同一个 id（落盘且读得回来）；
//   3. 不同机器（不同状态文件）→ 不同 id；
//   4. 文件损坏 / 落盘失败不抛异常，宁可换 id 也不能让插件起不来。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_INSTANCE_FILE, hostIdFor, loadInstanceId, readInstanceId, resolveHostId } from '../src/instance-id.mjs';
import { createCordisHost } from '../src/adapter/cordis-host.mjs';

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-instance-'));
const fileA = path.join(tmpRoot, 'a', 'instance.json');
const fileB = path.join(tmpRoot, 'b', 'instance.json');
const quiet = () => {};

console.log('\n本机实例标识\n');

// 1. 派生规则
check('默认状态文件在 mobile-access 目录下',
  DEFAULT_INSTANCE_FILE.endsWith(path.join('.dsh', 'mobile-access', 'instance.json')), DEFAULT_INSTANCE_FILE);
const id1 = hostIdFor('inst_abc123');
check('hostId 形态 = host_<10 位十六进制>', /^host_[0-9a-f]{10}$/.test(id1), id1);
check('同一实例标识派生出同一个 hostId', hostIdFor('inst_abc123') === id1);
check('不同实例标识派生出不同 hostId', hostIdFor('inst_abc124') !== id1, `${id1} / ${hostIdFor('inst_abc124')}`);
check('不是历史常量 host_cordis', id1 !== 'host_cordis');
check('空标识直接报错（不静默给一个假 id）', (() => {
  try { hostIdFor(''); return false; } catch { return true; }
})());

// 2. 首次生成 → 落盘 → 再次读取一致
const first = loadInstanceId({ file: fileA, env: {}, log: quiet });
check('首次生成立即写盘', fs.existsSync(fileA));
check('落盘内容可解析出同一个标识', readInstanceId(fileA) === first, `${readInstanceId(fileA)} / ${first}`);
check('标识形态 = inst_<24 位十六进制>', /^inst_[0-9a-f]{24}$/.test(first), first);
const again = loadInstanceId({ file: fileA, env: {}, log: quiet });
check('再次启动拿到同一个标识（重启不变）', again === first, `${again} / ${first}`);
check('hostId 因此也稳定', resolveHostId({ file: fileA, env: {}, log: quiet }) === hostIdFor(first));

// 状态文件权限：里面是本机唯一标识，不给同机其它用户读
const mode = fs.statSync(fileA).mode & 0o777;
check('状态文件权限 0600', mode === 0o600, mode.toString(8));

// 3. 不同机器互不相同（同一台机器两个安装目录也是两台）
const other = loadInstanceId({ file: fileB, env: {}, log: quiet });
check('不同状态文件生成不同标识', other !== first, `${other} / ${first}`);
check('不同机器的 hostId 不同', hostIdFor(other) !== hostIdFor(first));

// 4. 环境变量优先（联调 / 测试预置，不落盘）
const envId = loadInstanceId({ file: path.join(tmpRoot, 'never.json'), env: { DSH_HOST_INSTANCE_ID: 'inst_env_fixed' }, log: quiet });
check('env 覆盖生效', envId === 'inst_env_fixed', envId);
check('env 覆盖时不写盘', !fs.existsSync(path.join(tmpRoot, 'never.json')));

// 5. 文件损坏 → 重新生成，不抛异常
fs.writeFileSync(fileB, '{ 这不是 JSON');
const recovered = loadInstanceId({ file: fileB, env: {}, log: quiet });
check('坏文件不抛异常且给出可用标识', /^inst_[0-9a-f]{24}$/.test(recovered), recovered);
check('坏文件被新内容覆盖', readInstanceId(fileB) === recovered);

// 6. 落盘失败（目录不可写）也只记日志，不阻断
const badDir = path.join(tmpRoot, 'readonly');
fs.mkdirSync(badDir, { recursive: true });
fs.chmodSync(badDir, 0o500);
const logs = [];
const volatile = loadInstanceId({ file: path.join(badDir, 'instance.json'), env: {}, log: (m) => logs.push(m) });
check('不可写时仍返回可用标识', /^inst_[0-9a-f]{24}$/.test(volatile), volatile);
check('不可写时留了一行日志', logs.some((m) => m.includes('落盘失败')), logs.join(' | '));
fs.chmodSync(badDir, 0o700);

// 7. 适配器真正用上注入的 id（任务映射与 /host 必须同一个，否则手机端会认成两台）
const injected = 'host_1f7361d2da';
const adapter = createCordisHost({ ctx: { get: () => undefined }, hostId: injected, log: quiet });
check('cordis /host 用注入的 hostId', adapter.info().hostId === injected, adapter.info().hostId);
const legacy = createCordisHost({ ctx: { get: () => undefined }, log: quiet });
check('未注入时保持历史常量（老调用方行为不变）', legacy.info().hostId === 'host_cordis', legacy.info().hostId);

// 8. 源码里不许再出现把常量写死给产品的路径（防止改回常量）
const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, '..', 'entries', 'plugin.mjs'), 'utf8');
check('插件入口把实例 id 传给适配器', /createCordisHost\(\{[\s\S]{0,200}hostId,/.test(src));
check('插件入口不再写死 host_cordis', !/hostId:\s*'host_cordis'/.test(src));

console.log(`\n结果：${pass} 通过 / ${failures.length} 失败\n`);
fs.rmSync(tmpRoot, { recursive: true, force: true });
if (failures.length) process.exit(1);
