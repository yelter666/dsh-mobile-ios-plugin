// test/domain-migration.mjs — 换基础域名后的固定地址迁移
//
// 事故（2026-12-04 真机）：matrixboard.cn 要留给备案官网，固定地址整体迁到
// aimobile.top。另一台电脑升级插件、重启宿主后，面板与二维码仍然是旧域名，
// 扫码报「域名解析不到」。
//
// 根因不是「没有重算」——ensure() 里确实有「地址不属于当前域名就按原前缀重写」
// 的分支；但重写之后 cached.tunnelId / credentialsFile 都还在，正好命中下面那条
// 「端口顺延只改本地配置」的捷径，于是本地状态与 ingress 都换成了新域名，
// Cloudflare 上却从未建立过这条记录。本地看着成功，公网一片空白。
//
// 这里锁三件事：
//   1. 旧域名状态走 ensure 必须真的 route dns，且保留原前缀（用户不用记新地址）；
//   2. 不重建隧道（route dns 足矣，重建会让 credentials 与运行中的隧道一起换掉）；
//   3. 同域名重复开通仍然零 CLI 调用——原有快捷路径不能被这次修复带坏。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LocalProvisioner } from '../src/provision-local.mjs';
import { HostedProvisioner } from '../src/cloudflare.mjs';

const TID = '11111111-1111-1111-1111-111111111111';
const MACHINE = 'aaaaaaaaaaaaaaaa';
const OLD_DOMAIN = 'matrixboard.cn';
const NEW_DOMAIN = 'aimobile.top';

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

const tmpDirs = [];
function makeInstall({ hostname, subdomain = 'dsh-d84a490fcd', port = 3081 }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-migrate-'));
  tmpDirs.push(dir);
  const cfDir = path.join(dir, '.cloudflared');
  fs.mkdirSync(cfDir, { recursive: true });
  const credentialsFile = path.join(cfDir, `${TID}.json`);
  fs.writeFileSync(credentialsFile, '{}', { mode: 0o600 });
  fs.writeFileSync(path.join(cfDir, 'cert.pem'), 'fake', { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'machine-id'), `${MACHINE}\n`, { mode: 0o600 });

  const stateFile = path.join(dir, 'tunnel-named.json');
  const configFile = path.join(dir, 'tunnel-config.yml');
  fs.writeFileSync(stateFile, JSON.stringify({
    version: 1,
    hostname,
    subdomain,
    port,
    dnsOk: true,
    account: 'acc_1',
    tunnelId: TID,
    credentialsFile,
    configFile,
    machine: { id: MACHINE, hostname: 'test' },
  }, null, 2), { mode: 0o600 });

  return { dir, stateFile, configFile };
}

/** 记录 cloudflared 调用；DNS 自检固定返回指回本隧道的 CNAME。 */
function instrument({ dnsResolves = true } = {}) {
  const calls = [];
  return {
    calls,
    run: async (args) => { calls.push(args.join(' ')); return '[]'; },
    probe: async () => (dnsResolves
      ? { ok: true, kind: 'CNAME', records: [`${TID}.cfargotunnel.com`] }
      : { ok: false, kind: null, records: [] }),
    verifyAccess: async () => ({ state: 'ok', blocking: false, accountName: 'test' }),
  };
}

function provisioner(install, tools, extra = {}) {
  return new LocalProvisioner({
    baseDomain: NEW_DOMAIN,
    stateFile: install.stateFile,
    configFile: install.configFile,
    homeDir: install.dir,
    log: () => {},
    run: tools.run,
    probe: tools.probe,
    verifyAccess: tools.verifyAccess,
    ...extra,
  });
}

console.log('\n换基础域名：固定地址迁移\n');

// ── 1) 旧域名状态 → 必须补建新域名的 DNS 记录 ──
{
  const install = makeInstall({ hostname: `dsh-d84a490fcd.${OLD_DOMAIN}` });
  const tools = instrument();
  const p = provisioner(install, tools);
  const r = await p.ensure({ port: 3081 });

  check('地址换到当前域名', r.hostname === `dsh-d84a490fcd.${NEW_DOMAIN}`, r.hostname);
  check('保留原前缀（用户不用记新地址）', r.hostname.startsWith('dsh-d84a490fcd.'), r.hostname);
  check('真的写了 DNS（route dns --overwrite-dns）',
    tools.calls.some((c) => c.includes('route dns --overwrite-dns') && c.includes(r.hostname)),
    JSON.stringify(tools.calls));
  check('没有重建隧道（tunnel create 不该出现）',
    !tools.calls.some((c) => c.startsWith('tunnel create')), JSON.stringify(tools.calls));

  const saved = JSON.parse(fs.readFileSync(install.stateFile, 'utf8'));
  check('状态落盘为新域名', saved.hostname === `dsh-d84a490fcd.${NEW_DOMAIN}`, saved.hostname);
  check('迁移后记录了自检结论', saved.dnsOk === true, String(saved.dnsOk));

  const yml = fs.readFileSync(install.configFile, 'utf8');
  check('ingress 配置指向新域名', yml.includes(`hostname: dsh-d84a490fcd.${NEW_DOMAIN}`), yml);
  check('ingress 仍用原 tunnel', yml.includes(`tunnel: ${TID}`), yml);
}

// ── 2) 解析不通时，迁移照做但如实标记（不能假装可用）──
{
  const install = makeInstall({ hostname: `dsh-aabbccddee.${OLD_DOMAIN}`, subdomain: 'dsh-aabbccddee' });
  const tools = instrument({ dnsResolves: false });
  const p = provisioner(install, tools);
  const r = await p.ensure({ port: 3081 });

  check('解析不通仍完成地址迁移', r.hostname === `dsh-aabbccddee.${NEW_DOMAIN}`, r.hostname);
  check('解析不通时不谎报已生效', r.dnsOk !== true, String(r.dnsOk));
  check('解析不通时给出告警', Boolean(r.warning), String(r.warning));
  check('解析不通也写入了 DNS（记录已提交，等传播）',
    tools.calls.some((c) => c.includes('route dns --overwrite-dns')), JSON.stringify(tools.calls));
}

// ── 3) 回归：同域名重复开通仍然零 CLI 调用（快捷路径没被带坏）──
{
  const install = makeInstall({ hostname: `dsh-1f7361d2da.${NEW_DOMAIN}`, subdomain: 'dsh-1f7361d2da' });
  const tools = instrument();
  const p = provisioner(install, tools);
  const r = await p.ensure({ port: 3081 });

  check('同域名命中缓存：地址不变', r.hostname === `dsh-1f7361d2da.${NEW_DOMAIN}`, r.hostname);
  check('同域名命中缓存：不调 cloudflared', tools.calls.length === 0, JSON.stringify(tools.calls));
  check('同域名命中缓存：不标记新建', r.created === false);
}

// ── 4) 回归：同域名换端口只重写 ingress，不重复写 DNS ──
{
  const install = makeInstall({ hostname: `dsh-1f7361d2da.${NEW_DOMAIN}`, subdomain: 'dsh-1f7361d2da', port: 3081 });
  const tools = instrument();
  const p = provisioner(install, tools);
  const r = await p.ensure({ port: 3082 });

  check('换端口：地址不变', r.hostname === `dsh-1f7361d2da.${NEW_DOMAIN}`, r.hostname);
  check('换端口：不重复写 DNS',
    !tools.calls.some((c) => c.includes('route dns')), JSON.stringify(tools.calls));
  const yml = fs.readFileSync(install.configFile, 'utf8');
  check('换端口：ingress 端口已更新', yml.includes('service: http://127.0.0.1:3082'), yml);
}

// ── 5) hosted 形态（分发版）：同一份旧域名状态也不能命中短路 ──
//
// 真机就是这种形态：daily start 经 credential() → ensure()，同端口 + token 在手时
// 短路直接返回旧 hostname，重启宿主只会一遍遍把 matrixboard.cn 发出去。
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-migrate-hosted-'));
  tmpDirs.push(dir);
  const stateFile = path.join(dir, 'tunnel-named.json');
  const writeState = (hostname) => fs.writeFileSync(stateFile, JSON.stringify({
    version: 1,
    hostname,
    subdomain: 'dsh-d84a490fcd',
    port: 3081,
    token: 'tok_fake',
    tunnelId: TID,
    dnsOk: true,
  }), { mode: 0o600 });

  const enrollCalls = [];
  const fetchImpl = async (url, init) => {
    enrollCalls.push({ url, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        hostname: `dsh-d84a490fcd.${NEW_DOMAIN}`,
        tunnelId: TID,
        token: 'tok_new',
      }),
    };
  };
  const hosted = () => new HostedProvisioner({
    endpoint: 'https://enroll.example.test',
    enrollToken: 'enroll_fake',
    hostId: 'host_fake000000',
    baseDomain: NEW_DOMAIN,
    stateFile,
    fetchImpl,
    log: () => {},
    probe: async () => ({ ok: true, kind: 'CNAME', records: [`${TID}.cfargotunnel.com`] }),
  });

  writeState(`dsh-d84a490fcd.${OLD_DOMAIN}`);
  const r = await hosted().ensure({ port: 3081 });
  check('hosted：旧域名不命中短路，重新开通一次', enrollCalls.length === 1, `calls=${enrollCalls.length}`);
  check('hosted：回传原 subdomain（前缀不漂移）',
    enrollCalls[0]?.body?.subdomain === 'dsh-d84a490fcd', JSON.stringify(enrollCalls[0]?.body));
  check('hosted：地址换到当前域名', r.hostname === `dsh-d84a490fcd.${NEW_DOMAIN}`, r.hostname);
  const hostedSaved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  check('hosted：状态落盘为新域名', hostedSaved.hostname === `dsh-d84a490fcd.${NEW_DOMAIN}`, hostedSaved.hostname);
  check('hosted：拿到了新 token', hostedSaved.token === 'tok_new', String(hostedSaved.token));

  // 回归：同一域名不该每次启动都去打开通服务
  writeState(`dsh-d84a490fcd.${NEW_DOMAIN}`);
  enrollCalls.length = 0;
  const again = await hosted().ensure({ port: 3081 });
  check('hosted：同域名命中短路，零请求', enrollCalls.length === 0, `calls=${enrollCalls.length}`);
  check('hosted：同域名地址不变', again.hostname === `dsh-d84a490fcd.${NEW_DOMAIN}`, again.hostname);
}

for (const dir of tmpDirs) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 临时目录，清不掉无妨 */ }
}

console.log(`\n结果：${pass} 通过 / ${failures.length} 失败\n`);
if (failures.length) process.exitCode = 1;
