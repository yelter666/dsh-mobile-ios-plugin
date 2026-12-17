// test/cloudflared-install.mjs — cloudflared 自举安装回归（0.6.0 B+ 多源静默下载）
//
// 覆盖：官方资产解析与 sha256 固化、多源回退（npmmirror/npmjs → GitHub）、单源重试、
// Range 断点续传、sha256 篡改拦截、裸二进制/压缩包两条形态、魔数校验、幂等复用（含 macOS
// binSize 修正）、大小校验、失败清理、坏包自愈、发现链纳入组件目录。
// 全程用注入的 mock fetch/asset/sources + 临时目录，不访问网络、不写真实组件目录。

import { mkdtempSync, writeFileSync, existsSync, mkdirSync, openSync, readSync, closeSync, statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import {
  resolveAsset, ensureCloudflared, componentBinDir, CLOUDFLARED_RELEASE,
  extractTarGz, sniffBinary, sha256Hex,
} from '../src/cloudflared-install.mjs';
import { findCloudflared } from '../src/tunnel.mjs';
import { LocalProvisioner } from '../src/provision-local.mjs';

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const tmp = mkdtempSync(path.join(os.tmpdir(), 'cf-install-'));

// ---- 造「像真的一样」的二进制：魔数对了才算本平台可执行文件 ----
const FILL = 0x5a;
function fakeBinary(kind, size) {
  const buf = Buffer.alloc(size, FILL);
  if (kind === 'pe') buf.write('MZ', 0, 'latin1');
  else if (kind === 'elf') buf.writeUInt32LE(0x464c457f, 0);
  else if (kind === 'macho') buf.writeUInt32BE(0xfeedfacf, 0);
  return buf;
}

/** 最小 ustar 单文件归档 */
function tarWith(name, data) {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  h.write('0000755\0', 100, 8);
  h.write('0000000\0', 108, 8);
  h.write('0000000\0', 116, 8);
  h.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12);
  h.write('00000000000\0', 136, 12);
  h.write('        ', 148, 8);
  h.write('0', 156, 1);
  h.write('ustar\0' + '00', 257, 8);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([h, data, pad, Buffer.alloc(1024)]);
}

const okFetch = (buf) => async () => ({
  ok: true, status: 200,
  headers: { get: (k) => (k.toLowerCase() === 'content-length' ? String(buf.length) : null) },
  arrayBuffer: async () => buf,
});

/** 测试用资产：字节小、sha 与大小都由测试构造 */
function fakeAsset({ platform = 'win32', kind = 'pe', binSize = 4096, archive = null }) {
  const bin = platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  return {
    file: 'fake-asset', size: binSize, sha256: '', bin, archive, magic: kind, binSize,
    url: 'https://github.test/fake', sources: [],
  };
}

function src(payload, id = 'npmmirror', kind = 'npm') {
  return {
    id, kind, url: `https://registry.test/${id}/${payload.length}.tgz`,
    size: payload.length, sha256: sha256Hex(payload),
  };
}

/** 支持流式读取的内存响应（可模拟中途断流） */
function streamRes(buf, { status = 200, failAfterChunks = null, range = null } = {}) {
  const headers = {
    get: (k) => {
      const key = k.toLowerCase();
      if (key === 'content-length') return String(buf.length);
      if (key === 'content-range') return range;
      return null;
    },
  };
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    body: {
      getReader() {
        let i = 0;
        const chunks = 4;
        return {
          async read() {
            if (failAfterChunks !== null && i >= failAfterChunks) {
              throw Object.assign(new Error('network reset'), { name: 'Error' });
            }
            if (i >= chunks) return { done: true };
            const start = Math.floor((i * buf.length) / chunks);
            const end = Math.floor(((i + 1) * buf.length) / chunks);
            i += 1;
            return { done: false, value: buf.subarray(start, end) };
          },
        };
      },
    },
  };
}

const FAST = { attemptsPerSource: 1, backoffMs: [0] };

console.log('\ncloudflared 自举安装回归（B+ 多源 + sha256 + 续传）\n');

// ---- 1. 资产解析与固化哈希 ----
const win = resolveAsset({ platform: 'win32', arch: 'x64' });
check('Windows x64 解析到官方 exe', /releases\/download\/.+\/cloudflared-windows-amd64\.exe$/.test(win.url), win?.url);
check('Windows exe 期望字节数 = 实测 55584112', win.size === 55584112);
check('Windows 可执行文件名为 cloudflared.exe', win.bin === 'cloudflared.exe');
check('Windows 是裸二进制（无需解包）', win.archive === null);
check('Windows 官方 sha256 已固化', win.sha256 === 'd0e5ea55d46d0d28e5b55029f5a960b08751594634eb75e43652aeeb0082bcba');
const macArm = resolveAsset({ platform: 'darwin', arch: 'arm64' });
check('macOS arm64 解析到官方 tgz', /cloudflared-darwin-arm64\.tgz$/.test(macArm.url), macArm?.url);
check('macOS arm64 是压缩包（必须解包）', macArm.archive === 'tgz');
check('macOS arm64 字节数已实测（非 0，可做完整性校验）', macArm.size === 19979778);
check('macOS arm64 官方 sha256 已固化', macArm.sha256 === '898c3fbb9660b56c1badc03e9cb978e9c503c206dc9ce611126da681de726d60');
check('macOS x64 字节数 = 实测 21901409', resolveAsset({ platform: 'darwin', arch: 'x64' }).size === 21901409);
check('Linux arm64 字节数 = 实测 37846263', resolveAsset({ platform: 'linux', arch: 'arm64' }).size === 37846263);
check('未知平台返回 null（降级手动安装）', resolveAsset({ platform: 'freebsd', arch: 'x64' }) === null);
check('组件目录路径含版本号', componentBinDir({ home: '/h', version: '1.2.3' }).endsWith(path.join('components', 'cloudflared', '1.2.3')));
check('默认版本为实测最新 2026.12.0', CLOUDFLARED_RELEASE === '2026.12.0');

// ---- 1b. 下载源顺序：npmmirror → npmjs → GitHub ----
const srcIds = (win.sources || []).map((s) => s.id);
check('Windows x64 配置了 npm 平台包源', srcIds.includes('npmmirror') && srcIds.includes('npmjs'), srcIds.join(','));
check('npm 源排在 GitHub 之前', srcIds.indexOf('npmmirror') < srcIds.indexOf('github'));
check('npm 源指向 registry.npmmirror.com 的 tarball', win.sources.find((s) => s.id === 'npmmirror')?.url.includes(`registry.npmmirror.com/dsh-mobile-cloudflared-win32-x64/-/dsh-mobile-cloudflared-win32-x64-${CLOUDFLARED_RELEASE}.tgz`));
check('GitHub 兜底源仍保留', win.sources.some((s) => s.id === 'github' && s.url === win.url));
const winIa32 = resolveAsset({ platform: 'win32', arch: 'ia32' });
check('未发 npm 包的小众平台自动只走 GitHub', winIa32.sources.length === 1 && winIa32.sources[0].id === 'github');

// ---- 2. Windows：裸二进制直落 ----
const peBuf = fakeBinary('pe', 4096);
const peAsset = fakeAsset({ platform: 'win32', kind: 'pe', binSize: peBuf.length });
const dir1 = path.join(tmp, 'win');
const r1 = await ensureCloudflared({ destDir: dir1, platform: 'win32', arch: 'x64', asset: peAsset, sources: [src(peBuf)], fetchImpl: okFetch(peBuf), ...FAST });
check('Windows 下载成功返回 installed', r1.installed === true);
check('Windows 落点为组件目录内 exe', r1.executable === path.join(dir1, 'cloudflared.exe'));
check('Windows 文件真实存在', existsSync(r1.executable));
check('首次安装 reused=false', r1.reused === false);
check('结果标明命中来源', r1.source === 'npmmirror', String(r1.source));

// ---- 3. 幂等复用（大小 + 魔数）----
const r2 = await ensureCloudflared({
  destDir: dir1, platform: 'win32', arch: 'x64', asset: peAsset,
  fetchImpl: async () => { throw new Error('不应再次下载'); },
});
check('已存在且大小/魔数正确时幂等复用', r2.reused === true && r2.executable === r1.executable);

// ---- 4. macOS arm64：.tgz 必须解包成真正的 Mach-O 二进制（binSize 校验 + 复用）----
const dirMac = path.join(tmp, 'mac-arm');
const inner = fakeBinary('macho', 4096);
const macPayload = gzipSync(tarWith('cloudflared', inner));
const macAsset = fakeAsset({ platform: 'darwin', kind: 'macho', binSize: inner.length, archive: 'tgz' });
const rMac = await ensureCloudflared({ destDir: dirMac, platform: 'darwin', arch: 'arm64', asset: macAsset, sources: [src(macPayload)], fetchImpl: okFetch(macPayload), ...FAST });
check('macOS 安装后落点为 cloudflared（不带扩展名）', rMac.executable === path.join(dirMac, 'cloudflared'));
check('macOS 落盘内容 = 归档里的二进制（不是压缩包本体）', rMac.size === inner.length, `size=${rMac.size}`);
check('macOS 落盘魔数为 Mach-O（旧实现这里是 gzip 头）',
  sniffBinary(Buffer.from([0xcf, 0xfa, 0xed, 0xfe])) === 'macho'
  && sniffBinary(readHeadOf(rMac.executable)) === 'macho', String(sniffBinary(readHeadOf(rMac.executable))));
check('macOS 落盘大小 ≠ 下载大小（证明真的解包了）', rMac.size !== rMac.archiveSize);
const rMacReuse = await ensureCloudflared({
  destDir: dirMac, platform: 'darwin', arch: 'arm64', asset: macAsset,
  fetchImpl: async () => { throw new Error('macOS 已装好不应重下（旧版按 tgz 大小比对会误判）'); },
});
check('macOS 已装好后幂等复用（binSize 而非压缩包大小）', rMacReuse.reused === true, String(rMacReuse.reused));

// ---- 5. 归档结构异常（不重试同源）----
const dirBad = path.join(tmp, 'mac-bad');
const badPayload = gzipSync(Buffer.from('not a tar at all'));
let badErr = null;
let badCalls = 0;
try {
  await ensureCloudflared({
    destDir: dirBad, platform: 'darwin', arch: 'arm64',
    asset: fakeAsset({ platform: 'darwin', kind: 'macho', binSize: 4096, archive: 'tgz' }),
    sources: [src(badPayload)],
    fetchImpl: async (...args) => { badCalls += 1; return okFetch(badPayload)(...args); },
    attemptsPerSource: 3, backoffMs: [0, 0, 0],
  });
} catch (e) { badErr = e; }
check('归档里没有可执行文件抛 BAD_ARCHIVE（作为 lastCode 返回）', badErr?.lastCode === 'BAD_ARCHIVE', `${badErr?.code}/${badErr?.lastCode} ${badErr?.message}`);
check('归档结构错误不重试同一源（只请求 1 次）', badCalls === 1, `calls=${badCalls}`);
check('解包失败不留残缺文件', !existsSync(path.join(dirBad, 'cloudflared')));

// ---- 6. 平台不符的二进制必须拒收（下错源/被劫持到 HTML 页的兜底）----
const dirWrong = path.join(tmp, 'wrong-magic');
const wrongPayload = fakeBinary('pe', 4096);
let magicErr = null;
try {
  await ensureCloudflared({
    destDir: dirWrong, platform: 'linux', arch: 'x64',
    asset: fakeAsset({ platform: 'linux', kind: 'elf', binSize: 4096 }),
    sources: [src(wrongPayload)],
    fetchImpl: okFetch(wrongPayload), ...FAST,
  });
} catch (e) { magicErr = e; }
check('Linux 收到 PE 二进制 → BAD_BINARY', magicErr?.lastCode === 'BAD_BINARY', `${magicErr?.code}/${magicErr?.lastCode} ${magicErr?.message}`);
check('拒收后不留文件', !existsSync(path.join(dirWrong, 'cloudflared')));

// ---- 7. 已存在的坏文件要能自愈（旧版把 .tgz 写坏的那批机器）----
const dirHeal = path.join(tmp, 'heal');
mkdirSync(dirHeal, { recursive: true });
writeFileSync(path.join(dirHeal, 'cloudflared.exe'), Buffer.alloc(4096, 0x1f)); // 大小对、魔数错
const healAsset = fakeAsset({ platform: 'win32', kind: 'pe', binSize: 4096 });
const rHeal = await ensureCloudflared({
  destDir: dirHeal, platform: 'win32', arch: 'x64', asset: healAsset,
  sources: [src(peBuf)], fetchImpl: okFetch(peBuf), ...FAST,
});
check('大小对但魔数错的文件会被重下覆盖', rHeal.reused === false);
check('自愈后魔数正确', sniffBinary(readHeadOf(rHeal.executable)) === 'pe');

// ---- 8. 大小校验失败（且清理 partial）----
const dir2 = path.join(tmp, 'case2');
const shortPayload = fakeBinary('pe', 1234);
const badSizeSrc = { id: 'npmmirror', kind: 'npm', url: 'https://registry.test/short', size: 9999, sha256: sha256Hex(shortPayload) };
let sizeErr = null;
try {
  await ensureCloudflared({
    destDir: dir2, platform: 'win32', arch: 'x64', asset: fakeAsset({ platform: 'win32', kind: 'pe', binSize: 9999 }),
    sources: [badSizeSrc], fetchImpl: okFetch(shortPayload), ...FAST,
  });
} catch (e) { sizeErr = e; }
check('大小不符最终 ALL_SOURCES_FAILED 且 lastCode=SIZE_MISMATCH', sizeErr?.code === 'ALL_SOURCES_FAILED' && sizeErr?.lastCode === 'SIZE_MISMATCH', `${sizeErr?.code}/${sizeErr?.lastCode} ${sizeErr?.message}`);
check('校验失败后未留下残缺文件', !existsSync(path.join(dir2, 'cloudflared.exe')));
check('校验失败后未留下 .partial', !existsSync(path.join(dir2, 'cloudflared.exe.partial')));

// ---- 9. HTTP 失败 / 不支持平台 ----
const dir3 = path.join(tmp, 'case3');
let httpErr = null;
let httpCalls = 0;
try {
  await ensureCloudflared({
    destDir: dir3, platform: 'win32', arch: 'x64', asset: peAsset,
    sources: [src(peBuf)],
    fetchImpl: async () => { httpCalls += 1; return { ok: false, status: 403 }; },
    attemptsPerSource: 3, backoffMs: [0, 0, 0],
  });
} catch (e) { httpErr = e; }
check('HTTP 403 不重试并汇总为 ALL_SOURCES_FAILED', httpErr?.code === 'ALL_SOURCES_FAILED' && httpErr?.lastCode === 'DOWNLOAD_FAILED', `${httpErr?.code}/${httpErr?.lastCode}`);
check('4xx 不做无意义重试（只请求 1 次）', httpCalls === 1, `calls=${httpCalls}`);

let platErr = null;
try {
  await ensureCloudflared({
    destDir: path.join(tmp, 'case4'), platform: 'freebsd', arch: 'x64',
    fetchImpl: okFetch(fakeBinary('elf', 10)),
  });
} catch (e) { platErr = e; }
check('不支持平台抛 UNSUPPORTED_PLATFORM', platErr?.code === 'UNSUPPORTED_PLATFORM');

// ---- 10. 解包器单测（不依赖下载）----
const tarOk = gzipSync(tarWith('pkg/cloudflared', inner));
check('extractTarGz 能按 basename 取到文件', extractTarGz(tarOk, 'cloudflared').length === inner.length);
let zipErr = null;
try { extractTarGz(Buffer.from('plain'), 'cloudflared'); } catch (e) { zipErr = e; }
check('非 gzip 内容抛 BAD_ARCHIVE', zipErr?.code === 'BAD_ARCHIVE');

// ---- 11. 发现链：组件目录纳入 findCloudflared（装完即时可见）----
const fakeHome = path.join(tmp, 'home');
const compDir = path.join(fakeHome, '.dsh', 'mobile-access', 'components', 'cloudflared', CLOUDFLARED_RELEASE);
mkdirSync(compDir, { recursive: true });
const fakeBin = path.join(compDir, process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
const found = findCloudflared('auto', { HOME: fakeHome, USERPROFILE: fakeHome, PATH: '' });
check('findCloudflared 从组件目录发现刚装的二进制', found === fakeBin, `found=${found}`);
check('显式路径优先于组件目录', findCloudflared(fakeBin, { HOME: fakeHome, PATH: '' }) === fakeBin);
check('显式路径不存在返回 null', findCloudflared(path.join(tmp, 'nope'), { HOME: fakeHome, PATH: '' }) === null);

// 裸文件名要当作 PATH 里的名字继续搜（sidecar --tunnel-bin cloudflared 就是这么传的）
const pathDir = path.join(tmp, 'pathdir');
const emptyHome = path.join(tmp, 'emptyhome');
mkdirSync(pathDir, { recursive: true });
mkdirSync(emptyHome, { recursive: true });
const binName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
writeFileSync(path.join(pathDir, binName), 'x', { mode: 0o700 });
check('裸文件名按 PATH 解析（不再直接判缺失）',
  findCloudflared(binName, { HOME: emptyHome, USERPROFILE: emptyHome, PATH: pathDir })
  === path.join(pathDir, binName));

// 版本目录按数字比较：字符串排序会把 2026.9.1 排在 2026.12.0 前面（装新版本却用旧的）
const compRoot = path.join(fakeHome, '.dsh', 'mobile-access', 'components', 'cloudflared');
for (const v of ['2026.9.1', '2026.12.0']) {
  mkdirSync(path.join(compRoot, v), { recursive: true });
  writeFileSync(path.join(compRoot, v, process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared'), 'x', { mode: 0o700 });
}
check('组件目录按版本号数值取最新（2026.12.0 > 2026.9.1）',
  findCloudflared('auto', { HOME: fakeHome, USERPROFILE: fakeHome, PATH: '' }) === path.join(compRoot, '2026.12.0', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared'));

// ---- 12. 新机器真实路径：装好即可开通（不再信任构造时的裸名字）----
const prov = new LocalProvisioner({
  executable: process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared',
  env: { HOME: fakeHome, USERPROFILE: fakeHome, PATH: '' },
  homeDir: fakeHome,
  stateFile: null,
  baseDomain: 'aimobile.top',
});
check('开通器按发现链解析出组件目录里的绝对路径', prov.notConfiguredDetail.includes(fakeBin), prov.notConfiguredDetail);
check('开通文案带上实际域名（不再写死）', prov.notConfiguredDetail.includes('aimobile.top'));
const elsewhere = path.join(tmp, 'installed-elsewhere');
writeFileSync(elsewhere, 'x', { mode: 0o700 });
prov.useExecutable(elsewhere);
check('安装完成后可用 useExecutable 回填新路径', prov.notConfiguredDetail.includes('installed-elsewhere'), prov.notConfiguredDetail);

// ---- 13. B+ 多源回退：S1 失败 → S3 GitHub 成功 ----
{
  const dir = path.join(tmp, 'fallback');
  const payload = fakeBinary('pe', 4096);
  const sources = [
    { id: 'npmmirror', kind: 'npm', url: 'https://mirror.test/a.tgz', size: payload.length, sha256: sha256Hex(payload) },
    { id: 'github', kind: 'github', url: 'https://github.test/a.exe', size: payload.length, sha256: sha256Hex(payload) },
  ];
  const called = [];
  const fetchImpl = async (url) => {
    called.push(url);
    if (url.includes('mirror.test')) return { ok: false, status: 404 };
    return okFetch(payload)();
  };
  const res = await ensureCloudflared({
    destDir: dir, platform: 'win32', arch: 'x64', asset: fakeAsset({ platform: 'win32', kind: 'pe', binSize: payload.length }),
    sources, fetchImpl, ...FAST,
  });
  check('首源 404 自动换 GitHub 兜底成功', res.installed === true && res.source === 'github', `${res.source}`);
  check('按源顺序尝试（先 npmmirror 后 github）', called[0].includes('mirror.test') && called[1].includes('github.test'), called.join(' → '));
}

// ---- 14. sha256 篡改拦截：坏包不落盘并自动换源 ----
{
  const dir = path.join(tmp, 'tamper');
  const payload = fakeBinary('pe', 4096);
  const tampered = Buffer.from(payload);
  tampered[100] = 0x00; // 篡改 1 字节
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return okFetch(url.includes('mirror.test') ? tampered : payload)();
  };
  const sources = [
    { id: 'npmmirror', kind: 'npm', url: 'https://mirror.test/t.tgz', size: payload.length, sha256: sha256Hex(payload) },
    { id: 'github', kind: 'github', url: 'https://github.test/t.exe', size: payload.length, sha256: sha256Hex(payload) },
  ];
  const res = await ensureCloudflared({
    destDir: dir, platform: 'win32', arch: 'x64', asset: fakeAsset({ platform: 'win32', kind: 'pe', binSize: payload.length }),
    sources, fetchImpl, ...FAST,
  });
  check('篡改 1 字节被 sha256 拦下并换源成功', res.installed === true && res.source === 'github' && calls.length === 2, `${res.source} calls=${calls.length}`);
  const onDisk = readHeadOf(path.join(dir, 'cloudflared.exe'));
  check('落盘的是未篡改版本（校验在写盘前）', sniffBinary(onDisk) === 'pe' && statSync(path.join(dir, 'cloudflared.exe')).size === payload.length);
  check('不残留坏 partial', !existsSync(path.join(dir, 'cloudflared.exe.partial')));
}

// ---- 15. 单源重试：可恢复错误在同一源重试 3 次后才换源 ----
{
  const dir = path.join(tmp, 'retry');
  const payload = fakeBinary('pe', 4096);
  let firstTries = 0;
  const fetchImpl = async (url) => {
    if (url.includes('mirror.test')) {
      firstTries += 1;
      throw new Error('ETIMEDOUT');
    }
    return okFetch(payload)();
  };
  const sources = [
    { id: 'npmmirror', kind: 'npm', url: 'https://mirror.test/r.tgz', size: payload.length, sha256: sha256Hex(payload) },
    { id: 'github', kind: 'github', url: 'https://github.test/r.exe', size: payload.length, sha256: sha256Hex(payload) },
  ];
  const res = await ensureCloudflared({
    destDir: dir, platform: 'win32', arch: 'x64', asset: fakeAsset({ platform: 'win32', kind: 'pe', binSize: payload.length }),
    sources, fetchImpl, attemptsPerSource: 3, backoffMs: [0, 0, 0], sleepImpl: async () => {},
  });
  check('单源失败重试 3 次后才换源', firstTries === 3 && res.source === 'github', `tries=${firstTries} source=${res.source}`);
}

// ---- 16. Range 断点续传：中断后第二次带 Range 续下剩余字节 ----
{
  const dir = path.join(tmp, 'resume');
  const payload = fakeBinary('pe', 8192);
  let calls = 0;
  let rangeHeader = null;
  const fetchImpl = async (url, opts = {}) => {
    calls += 1;
    const headers = opts.headers || {};
    if (calls === 1) {
      // 第一轮：流到第 1 个 chunk（2048B）后断流
      const first = payload.subarray(0, 2048);
      return {
        ok: true, status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-length' ? String(payload.length) : null) },
        body: {
          getReader() {
            let i = 0;
            return {
              async read() {
                if (i === 0) { i += 1; return { done: false, value: first }; }
                throw new Error('connection reset');
              },
            };
          },
        },
      };
    }
    rangeHeader = headers.Range || null;
    const m = /^bytes=(\d+)-$/.exec(rangeHeader || '');
    const start = m ? Number(m[1]) : 0;
    const rest = payload.subarray(start);
    return {
      ok: true, status: 206,
      headers: {
        get: (k) => {
          const key = k.toLowerCase();
          if (key === 'content-length') return String(rest.length);
          if (key === 'content-range') return `bytes ${start}-${payload.length - 1}/${payload.length}`;
          return null;
        },
      },
      body: {
        getReader() {
          let done = false;
          return {
            async read() {
              if (done) return { done: true };
              done = true;
              return { done: false, value: rest };
            },
          };
        },
      },
    };
  };
  const res = await ensureCloudflared({
    destDir: dir, platform: 'win32', arch: 'x64',
    asset: fakeAsset({ platform: 'win32', kind: 'pe', binSize: payload.length }),
    sources: [{ id: 'npmmirror', kind: 'npm', url: 'https://mirror.test/resume.tgz', size: payload.length, sha256: sha256Hex(payload) }],
    fetchImpl, attemptsPerSource: 2, backoffMs: [0], sleepImpl: async () => {},
  });
  check('断流后第二次请求携带 Range 续传剩余字节', rangeHeader === 'bytes=2048-', String(rangeHeader));
  check('续传完成并通过 sha256 与大小校验', res.installed === true && res.source === 'npmmirror');
  check('续传落盘为完整 8192B 二进制', statSync(res.executable).size === 8192);
}

// ---- 回归（2026-12-17）：Windows/Linux 的 npm 平台包是 tgz，必须按「源」解包 ----
// 真机事故：Win 上删掉 cloudflared 后自动准备，进度 0→100% 反复滚、越滚越慢。
// 根因：npm 平台包是 .tgz（内含 package/<bin>），但 asset.archive=null（GitHub 是裸 exe），
// 旧代码按 asset.archive 判解包 → tgz 当裸 exe → 大小不符 → 换源重下（多源从头下）。
{
  const bin = fakeBinary('pe', 4096);
  const tgz = gzipSync(tarWith('package/cloudflared.exe', bin)); // 真实 npm 平台包形态
  const dir = path.join(tmp, 'npm-tgz-win');
  const srcNpm = {
    id: 'npmmirror', kind: 'npm', archive: 'tgz', // buildSources 现在逐源标注 archive
    url: 'https://registry.npmmirror.com/fake/-/fake.tgz',
    size: tgz.length, sha256: sha256Hex(tgz),
  };
  let downloads = 0;
  const fetchImpl = async () => {
    downloads += 1;
    return { ok: true, status: 200, headers: { get: () => String(tgz.length) }, arrayBuffer: async () => tgz };
  };
  const res = await ensureCloudflared({
    destDir: dir, platform: 'win32', arch: 'x64',
    asset: fakeAsset({ platform: 'win32', kind: 'pe', binSize: bin.length }),
    sources: [srcNpm], fetchImpl, attemptsPerSource: 3, backoffMs: [0], sleepImpl: async () => {},
  });
  check('Win npm tgz 源一次解包成功（不换源重下）', res.installed === true && downloads === 1, `installed=${res.installed} downloads=${downloads}`);
  check('解包后落盘为 PE 二进制（不是 tgz）', existsSync(res.executable) && sniffBinary(readHeadOf(res.executable), 'win32') === 'pe');
  check('落盘大小 = 解包后二进制大小', statSync(res.executable).size === bin.length, `${statSync(res.executable).size} vs ${bin.length}`);
  check('source 正确回传', res.source === 'npmmirror', String(res.source));

  // 对照：源未标 archive（旧调用/老测试语义）时按 asset.archive 判，裸 payload 仍能装
  const dir2 = path.join(tmp, 'legacy-bare');
  const bare = fakeBinary('pe', 4096);
  const res2 = await ensureCloudflared({
    destDir: dir2, platform: 'win32', arch: 'x64',
    asset: fakeAsset({ platform: 'win32', kind: 'pe', binSize: bare.length }),
    sources: [{ id: 'legacy', kind: 'github', url: 'https://x/fake', size: bare.length, sha256: sha256Hex(bare) }],
    fetchImpl: okFetch(bare), attemptsPerSource: 1, backoffMs: [0], sleepImpl: async () => {},
  });
  check('兼容：源未标 archive 时回退 asset.archive（裸 exe 照常装）', res2.installed === true);
}

console.log(`\n结果：${pass} 通过 / ${failures.length} 失败\n`);
if (failures.length) process.exit(1);

function readHeadOf(file) {
  const fd = openSync(file, 'r');
  const b = Buffer.alloc(8);
  readSync(fd, b, 0, 8, 0);
  closeSync(fd);
  return b;
}
