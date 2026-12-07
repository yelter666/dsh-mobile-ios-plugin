// test/plugin-selfupdate.mjs — 网关侧插件自更新（不依赖宿主 pluginManager）
//
// 背景：宿主拿不到 remote.pluginManager 时，老实现只剩「复制包名 → 去插件页粘贴」，
// 而 dsh-app:// 页面里剪贴板本身也不可用，于是「一键更新」与「复制」同时失效。
// 这里锁住网关自更新的契约：shasum 校验、版本核对、备份、幂等、失败不落盘。
// 全程注入 fetch/exec，不联网、不解真包。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { selfUpdatePlugin, fetchLatestVersion, PLUGIN_NAME } from '../src/plugin-update.mjs';
import { buildTgz } from './lib/tgz.mjs';

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-selfupdate-'));
const sha1 = (buf) => createHash('sha1').update(buf).digest('hex');
// 必须 >1024 字节，否则会被「下载内容异常」挡下
const TARBALL = Buffer.alloc(2048, 7);

function makeRoot(version) {
  const root = fs.mkdtempSync(path.join(tmp, 'root-'));
  fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: PLUGIN_NAME, version }));
  fs.writeFileSync(path.join(root, 'lib', 'client.js'), '// old build\n');
  return root;
}

/** 假 fetch：元数据 + tarball；sum 可覆盖以模拟校验失败。 */
function fakeFetch({ version = '0.2.9', shasum = sha1(TARBALL) } = {}) {
  const calls = [];
  const impl = async (url) => {
    calls.push(String(url));
    if (String(url).includes(`${PLUGIN_NAME}`) && !String(url).endsWith('.tgz')) {
      return {
        ok: true,
        json: async () => ({
          'dist-tags': { latest: version },
          versions: { [version]: { dist: { tarball: 'https://registry.example.test/pkg.tgz', shasum } } },
        }),
      };
    }
    if (String(url).endsWith('.tgz')) return { ok: true, arrayBuffer: async () => TARBALL };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  impl.calls = calls;
  return impl;
}

/** 假解包：在 tar 的 -C 目录下造出 package/，模拟真实 tarball 结构。 */
function fakeExec(version) {
  return async (cmd, args) => {
    const i = args.indexOf('-C');
    const dir = args[i + 1];
    const pkg = path.join(dir, 'package');
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: PLUGIN_NAME, version }));
    fs.mkdirSync(path.join(pkg, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'lib', 'client.js'), '// new build\n');
  };
}

console.log('\n网关自更新\n');

// 1. 正常升级：覆盖安装、备份旧目录、声明需重启
{
  const root = makeRoot('0.2.8');
  const res = await selfUpdatePlugin({
    pluginRoot: root, fetchImpl: fakeFetch(), execImpl: fakeExec('0.2.9'),
  });
  check('升级成功 ok=true', res.ok === true);
  check('from/to 如实回报', res.from === '0.2.8' && res.to === '0.2.9');
  check('changed=true', res.changed === true);
  check('安装目录版本已更新', JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version === '0.2.9');
  check('插件代码确实被替换', fs.readFileSync(path.join(root, 'lib', 'client.js'), 'utf8').includes('new build'));
  check('声明需要重启才生效', res.restartRequired === true);
  check('旧目录已备份', Boolean(res.backup) && fs.existsSync(res.backup));
  check('备份里是旧版本', JSON.parse(fs.readFileSync(path.join(res.backup, 'package.json'), 'utf8')).version === '0.2.8');
}

// 2. 完整性校验失败：必须中止，且一个字节都不能落盘
{
  const root = makeRoot('0.2.8');
  let err = null;
  try {
    await selfUpdatePlugin({ pluginRoot: root, fetchImpl: fakeFetch({ shasum: 'deadbeef' }), execImpl: fakeExec('0.2.9') });
  } catch (e) { err = e; }
  check('校验失败抛错', Boolean(err));
  check('错误点明完整性校验', /完整性校验失败/.test(err?.message || ''));
  check('失败后版本未被改动', JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version === '0.2.8');
  check('失败后无备份残留目录', fs.readdirSync(path.dirname(root)).every((n) => !n.startsWith(`.${PLUGIN_NAME}.backup-`)));
}

// 3. 已是目标版本：幂等返回，不重复下载安装
{
  const root = makeRoot('0.2.9');
  const probe = fakeFetch({ version: '0.2.9' });
  const res = await selfUpdatePlugin({ pluginRoot: root, fetchImpl: probe, execImpl: fakeExec('0.2.9') });
  check('同版本 changed=false', res.changed === false);
  check('同版本不产生备份', res.backup === null);
  check('同版本不需要重启', res.restartRequired === false);
  check('同版本不下载 tarball', !probe.calls.some((u) => u.endsWith('.tgz')));
}

// 4. registry 全不可达：如实报错，不能假装成功
{
  const root = makeRoot('0.2.8');
  let err = null;
  try {
    await selfUpdatePlugin({
      pluginRoot: root,
      fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
      execImpl: fakeExec('0.2.9'),
    });
  } catch (e) { err = e; }
  check('源不可达时抛错', Boolean(err));
  check('错误提示无法获取版本信息', /无法获取版本信息/.test(err?.message || ''));
}

// 5. 解包版本与元数据不一致：拒绝覆盖（防投毒/错包）
{
  const root = makeRoot('0.2.8');
  let err = null;
  try {
    await selfUpdatePlugin({ pluginRoot: root, fetchImpl: fakeFetch({ version: '0.2.9' }), execImpl: fakeExec('9.9.9') });
  } catch (e) { err = e; }
  check('解包版本不符时抛错', Boolean(err));
  check('错误点明解包版本不符', /解包版本不符/.test(err?.message || ''));
  check('不符时原版本保持不动', JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version === '0.2.8');
}

// 6. 内置解包路径：真 tgz + 系统 tar 不可用也必须成功
//    现实中 Windows 老版本没有 tar.exe，这一步失败就等于「无法自动更新」。
{
  const root = makeRoot('0.2.8');
  const realTgz = buildTgz({
    'package/package.json': JSON.stringify({ name: PLUGIN_NAME, version: '0.2.14' }),
    'package/lib/client.js': '// built-in untar\n',
    // 真实的插件包远大于 1KB，这里塞一段不可压缩内容，避免被「下载内容异常」挡下
    'package/assets/blob.bin': randomBytes(4096),
  });
  const shasum = sha1(realTgz);
  const fetchImpl = async (url) => {
    if (String(url).endsWith('.tgz')) return { ok: true, arrayBuffer: async () => realTgz };
    return {
      ok: true,
      json: async () => ({
        'dist-tags': { latest: '0.2.14' },
        versions: { '0.2.14': { dist: { tarball: 'https://registry.example.test/pkg.tgz', shasum } } },
      }),
    };
  };
  let tarCalled = false;
  const res = await selfUpdatePlugin({
    pluginRoot: root,
    fetchImpl,
    execImpl: async () => { tarCalled = true; throw new Error('tar 不存在'); },
  });
  check('内置解包完成升级（不依赖系统 tar）', res.changed === true && !tarCalled);
  check('内置解包后代码已替换', fs.readFileSync(path.join(root, 'lib', 'client.js'), 'utf8').includes('built-in untar'));
  check('内置解包后版本正确', JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version === '0.2.14');
}

// 7. 装在宿主配置档里：更新后必须同步版本钉，否则下次 install 按旧钉回滚
//    真实事故发生在这里：0.2.14 手工拷进 node_modules，配置档与锁文件还写着 0.2.7，
//    宿主任何一次 install 都会把带 macOS 缺陷的旧版装回来。
{
  const profile = fs.mkdtempSync(path.join(tmp, 'profile-'));
  const root = path.join(profile, 'node_modules', PLUGIN_NAME);
  fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: PLUGIN_NAME, version: '0.2.14' }));
  fs.writeFileSync(path.join(root, 'lib', 'client.js'), '// 0.2.14\n');
  fs.writeFileSync(path.join(profile, 'package.json'), `${JSON.stringify({
    name: 'dsh-profile-desktop',
    private: true,
    dependencies: { [PLUGIN_NAME]: '0.2.14' },
  }, null, 2)}\n`);
  fs.writeFileSync(path.join(profile, 'pnpm-lock.yaml'), [
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .:',
    '    dependencies:',
    `      ${PLUGIN_NAME}:`,
    '        specifier: 0.2.14',
    '        version: 0.2.14',
    '',
    'packages:',
    '',
    `  ${PLUGIN_NAME}@0.2.14:`,
    '    resolution: {integrity: sha512-STALEOLDHASH==}',
    "    engines: {node: '>=20'}",
    '',
    'snapshots:',
    '',
    `  ${PLUGIN_NAME}@0.2.14: {}`,
    '',
  ].join('\n'));

  const tgz = buildTgz({
    'package/package.json': JSON.stringify({ name: PLUGIN_NAME, version: '0.2.15' }),
    'package/lib/client.js': '// 0.2.15\n',
    'package/assets/blob.bin': randomBytes(4096),
  });
  const fetchImpl = async (url) => {
    if (String(url).endsWith('.tgz')) return { ok: true, arrayBuffer: async () => tgz };
    return {
      ok: true,
      json: async () => ({
        'dist-tags': { latest: '0.2.15' },
        versions: { '0.2.15': { dist: { tarball: 'https://registry.example.test/pkg.tgz', shasum: sha1(tgz) } } },
      }),
    };
  };
  const res = await selfUpdatePlugin({
    pluginRoot: root, fetchImpl, execImpl: async () => { throw new Error('不应回退到系统 tar'); },
  });
  const manifest = JSON.parse(fs.readFileSync(path.join(profile, 'package.json'), 'utf8'));
  const lock = fs.readFileSync(path.join(profile, 'pnpm-lock.yaml'), 'utf8');
  const wantIntegrity = `sha512-${createHash('sha512').update(tgz).digest('base64')}`;
  check('装在配置档里：更新成功', res.changed === true && res.to === '0.2.15');
  check('配置档版本钉已同步', res.pinSynced === true, String(res.pinSynced));
  check('package.json 依赖已改为 0.2.15', manifest.dependencies[PLUGIN_NAME] === '0.2.15');
  check('锁文件 specifier 已同步', lock.includes('specifier: 0.2.15'));
  check('锁文件 importers.version 已同步', /version: 0\.2\.15/.test(lock));
  check('锁文件条目头已同步（packages + snapshots）', (lock.match(new RegExp(`${PLUGIN_NAME}@0\\.2\\.15`, 'g')) || []).length === 2);
  check('锁文件不再残留旧版本', !lock.includes(`${PLUGIN_NAME}@0.2.14`));
  check('锁文件 integrity 用新 tarball 现算', lock.includes(wantIntegrity));
  check('旧 integrity 已消失', !lock.includes('STALEOLDHASH'));
}

// 8. 开发态（不在 node_modules 里跑）：不许去改仓库上层的 package.json
{
  const root = makeRoot('0.2.8');
  const upper = path.join(path.dirname(root), 'package.json');
  const marker = `${JSON.stringify({ name: 'workspace', dependencies: { [PLUGIN_NAME]: '0.2.8' } }, null, 2)}\n`;
  fs.writeFileSync(upper, marker);
  const res = await selfUpdatePlugin({ pluginRoot: root, fetchImpl: fakeFetch(), execImpl: fakeExec('0.2.9') });
  check('开发态不同步版本钉', res.pinSynced === false, String(res.pinSynced));
  check('开发态上层 package.json 原样保留', fs.readFileSync(upper, 'utf8') === marker);
}

// 9. 只查版本（fetchLatestVersion）：面板「检查更新」改走网关，不再由渲染进程直连。
//    2026-12-07 真机事故：dsh-app:// 页面里直连 registry 一律 Failed to fetch（两源全灭）。
{
  const okFetch = (version) => async () => ({ ok: true, status: 200, json: async () => ({ version }) });
  const failFetch = (status) => async () => ({ ok: false, status, json: async () => ({}) });
  const throwFetch = (message, name = 'TypeError') => async () => {
    throw Object.assign(new Error(message), { name });
  };
  const noVersion = async () => ({ ok: true, status: 200, json: async () => ({ name: 'x' }) });

  const one = await fetchLatestVersion({ fetchImpl: okFetch('9.9.9') });
  check('官方源命中：直接返回版本，不重复问镜像',
    one.ok === true && one.latest === '9.9.9' && one.attempts.length === 1, JSON.stringify(one));
  check('官方源命中：登记用的是哪个 registry', one.registry === 'https://registry.npmjs.org', one.registry);

  const fallback = await fetchLatestVersion({
    registries: ['https://a.test', 'https://b.test'],
    fetchImpl: (url) => (String(url).includes('a.test') ? failFetch(503)(url) : okFetch('1.2.3')(url)),
  });
  check('官方源 5xx → 自动换镜像并成功',
    fallback.ok === true && fallback.latest === '1.2.3' && fallback.registry === 'https://b.test',
    JSON.stringify(fallback));
  check('失败的那个源留下 status 证据', fallback.attempts[0]?.status === 503, JSON.stringify(fallback.attempts[0]));

  const dead = await fetchLatestVersion({
    registries: ['https://a.test', 'https://b.test'],
    fetchImpl: throwFetch('Failed to fetch'),
  });
  check('两源都连不上：ok=false 且不伪造版本', dead.ok === false && dead.latest === null, JSON.stringify(dead));
  check('两源都连不上：错误里分段列出每个源（不吞成一句「不可达」）',
    /a\.test/.test(dead.error) && /b\.test/.test(dead.error) && /Failed to fetch/.test(dead.error), dead.error);

  const timeout = await fetchLatestVersion({
    registries: ['https://a.test'],
    timeoutMs: 1234,
    fetchImpl: throwFetch('The operation was aborted due to timeout', 'TimeoutError'),
  });
  check('超时翻成「超时（ms）」而不是英文 aborted', /超时（1234ms）/.test(timeout.error), timeout.error);

  const notPublished = await fetchLatestVersion({ registries: ['https://a.test'], fetchImpl: failFetch(404) });
  check('404 保留 status（面板据此判「尚未发布」）',
    notPublished.ok === false && notPublished.attempts[0]?.status === 404, JSON.stringify(notPublished));

  const empty = await fetchLatestVersion({ registries: ['https://a.test'], fetchImpl: noVersion });
  check('响应缺 version：不把空串当版本', empty.ok === false && /version/.test(empty.error), empty.error);

  const calls = [];
  await fetchLatestVersion({
    fetchImpl: async (url) => { calls.push(String(url)); return { ok: true, status: 200, json: async () => ({ version: '1.0.0' }) }; },
  });
  check('查的是 /latest 端点（只读、不拉整包元数据）', calls[0]?.endsWith(`/${PLUGIN_NAME}/latest`), calls[0]);
}

fs.rmSync(tmp, { recursive: true, force: true });

console.log(`\n结果：${pass} 通过 / ${failures.length} 失败\n`);
if (failures.length) process.exit(1);
