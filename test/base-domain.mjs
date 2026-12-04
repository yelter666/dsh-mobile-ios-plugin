// test/base-domain.mjs — 通道基础域名必须只有一个来源
//
// 背景（2026-12-02）：matrixboard.cn 因备案把 NS 交给境内接入商，Cloudflare
// 侧所有固定地址迁到 aimobile.top。此前 'matrixboard.cn' 这个字面量散在 12 处
// 默认值里（cloudflare / provision-local / provision-select / tunnel-error /
// sidecar / distribution-config），换域名时只能靠 grep 逐个改，漏一处就会出现
// 「同一个域名，开通器用旧的、分发用新的」——症状是部分机器地址莫名拿不到。
//
// 这里锁三件事：
//   1. 默认值来自 base-domain.mjs，可用 DSH_TUNNEL_BASE_DOMAIN 覆盖；
//   2. 各开通器不传 baseDomain 时，用的就是这一个值；
//   3. 分发配置（endpoint / baseDomain）与新域名一致；
//   4. 生产默认值不许再以字面量形式出现在其它源码里。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_BASE_DOMAIN } from '../src/base-domain.mjs';
import { createProvisioner } from '../src/cloudflare.mjs';
import { DISTRIBUTION_TUNNEL } from '../src/distribution-config.mjs';

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

console.log('\n通道域名单一来源\n');

// 1. 形态合法
check('默认基础域名是合法域名', /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(DEFAULT_BASE_DOMAIN),
  DEFAULT_BASE_DOMAIN);
check('不含前导点（写错会生成 ..domain）', !DEFAULT_BASE_DOMAIN.startsWith('.'));
check('全小写（DNS 不区分大小写，大小写混用会写重记录）', DEFAULT_BASE_DOMAIN === DEFAULT_BASE_DOMAIN.toLowerCase());

// 2. 各开通器不传 baseDomain 时用的就是这一个值
const cf = createProvisioner({ apiToken: 't', accountId: 'a' }, {});
check('cloudflare 开通器默认值来自单一来源', cf?.baseDomain === DEFAULT_BASE_DOMAIN, String(cf?.baseDomain));
const st = createProvisioner({ provisioner: 'state' }, { stateFile: '/tmp/nope-dsh-state.json' });
check('state 开通器默认值一致（无状态时应为 null）', st === null || st.baseDomain === DEFAULT_BASE_DOMAIN);

// 3. 分发配置与新域名一致（最容易只改一处的地方）
check('分发 baseDomain 与默认值一致', DISTRIBUTION_TUNNEL.baseDomain === DEFAULT_BASE_DOMAIN,
  DISTRIBUTION_TUNNEL.baseDomain);
check('分发 endpoint 落在该域名下',
  String(DISTRIBUTION_TUNNEL.endpoint).endsWith(`.${DEFAULT_BASE_DOMAIN}`), String(DISTRIBUTION_TUNNEL.endpoint));
check('分发 endpoint 是 https', String(DISTRIBUTION_TUNNEL.endpoint).startsWith('https://'));

// 4. 源码里不许再有生产域名的字面量（注释里的说明不算）
const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(here, '..', 'src');
const entriesDir = path.join(here, '..', 'entries');
const offenders = [];
for (const dir of [srcDir, entriesDir]) {
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.mjs'))) {
    const full = path.join(dir, f);
    if (full.endsWith(path.join('src', 'base-domain.mjs'))) continue; // 默认值本体
    const lines = fs.readFileSync(full, 'utf8').split('\n');
    lines.forEach((line, i) => {
      const trimmed = line.trim();
      // 跳过行注释与块注释（JSDoc 里写示例域名是说明，不是配置）
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
      const code = line.split('//')[0];
      if (/['"`][^'"`]*\.(cn|top)['"`]/.test(code) && /matrixboard|aimobile/.test(code)) {
        offenders.push(`${f}:${i + 1}`);
      }
    });
  }
}
check('源码中的生产域名只出现在 base-domain.mjs', offenders.length === 0, offenders.join(', '));

// 5. 环境变量可覆盖（私有部署不必改代码）——用 URL query 绕开模块缓存
process.env.DSH_TUNNEL_BASE_DOMAIN = 'Tunnel.Example.COM';
const overridden = await import('../src/base-domain.mjs?override=1');
check('环境变量可覆盖默认值', overridden.DEFAULT_BASE_DOMAIN === 'tunnel.example.com',
  overridden.DEFAULT_BASE_DOMAIN);

// 工厂级跟随：环境变量覆盖后，不传 baseDomain 的开通器必须也用覆盖值。
// 这条防的是「模块改了、工厂却写死另一处」——这正是换域名时漏改的典型症状。
// 必须用子进程：ESM 里 cloudflare.mjs 内部 import 的是无 query 的 base-domain.mjs，
// 同进程里给它加 query 只会让外层模块缓存分裂，工厂仍拿到旧值（假失败）。
delete process.env.DSH_TUNNEL_BASE_DOMAIN;
const { execFileSync } = await import('node:child_process');
const probeFactory = `
  import { createProvisioner } from ${JSON.stringify(new URL('../src/cloudflare.mjs', import.meta.url).href)};
  const p = createProvisioner({ apiToken: 't', accountId: 'a' }, {});
  process.stdout.write(String(p?.baseDomain ?? '<null>'));
`;
const factoryDomain = execFileSync(process.execPath, ['--input-type=module', '-e', probeFactory], {
  env: { ...process.env, DSH_TUNNEL_BASE_DOMAIN: 'Tunnel.Example.COM' },
  encoding: 'utf8',
});
check('工厂默认值跟随环境变量覆盖', factoryDomain === 'tunnel.example.com', factoryDomain);

console.log(`\n结果：${pass} 通过 / ${failures.length} 失败\n`);
if (failures.length) process.exit(1);
