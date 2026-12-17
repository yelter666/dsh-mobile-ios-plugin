// cloudflared-install.mjs — cloudflared 自举安装（每机首次开启远程时后台静默下载）
//
// 设计原则（0.6.0 B+ 方案，2026-12-16）：
// 1. **缺依赖即后台自动下载，可在面板看到进度、可取消、可配置关闭**（tunnel.autoDownload）。
//    （旧版原则是「只在用户确认后下载」，B+ 已明确变更：用户点「开启远程」时直接后台准备好，
//    完成后自动继续，失败才回退「复制指令交给 Harness Agent」的兜底弹窗。）
// 2. **多源下载**：S1 npmmirror 平台包 tarball（国内加速，10 MB/s 级）→ S1b npmjs 官方源
//    → S3 GitHub Release（兜底）。按顺序尝试，单源内重试 3 次（退避 1/2/4s），失败自动换源。
// 3. **如实校验**：sha256（发布时固化）→ 文件字节数 → 归档解包 → 平台魔数（PE/Mach-O/ELF）
//    → 二进制字节数。任一不过删除临时文件并换源，绝不落坏文件。
// 4. **断点续传**：原始下载落在 `.partial`，重试/换源前支持 HTTP Range 续传；校验失败才丢弃。
// 5. **只落私有目录**：~/.dsh/mobile-access/components/cloudflared/<version>/，不改系统 PATH。
// 6. **幂等**：目标已存在且大小 + 魔数吻合直接返回，不重复下载。

import {
  closeSync, mkdirSync, openSync, readSync, writeSync, readFileSync,
  writeFileSync, existsSync, statSync, unlinkSync, chmodSync, renameSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { extractTgzEntry } from './tar.mjs';

export { extractTgzEntry as extractTarGz } from './tar.mjs';

/**
 * 版本清单 gateway/src/cloudflared-release.json（由 tools/release-cloudflared-assets.mjs 生成，
 * 升级 cloudflared 时重跑该工具写入清单即可，无需手改源码）：
 * - `version`：cloudflared 版本号（同时是 npm 平台包的版本号，如 2026.12.0）；
 * - `platforms.<os>.<arch>`：
 *   - `file` / `size` / `sha256`：GitHub Release 原始资产（api.github.com 的 size 与 digest 固化；
 *     sha256 可独立复核任何下载到的字节）；
 *   - `bin` / `archive` / `magic` / `binSize`：解包后的目标二进制形态与字节数
 *     （macOS 只提供 .tgz 内含 cloudflared；Linux/Windows 是裸二进制。早先实现曾把 .tgz 整个写成
 *     目标文件，chmod 也「成功」，一执行就报格式错误）；
 *   - `npm`：发布到 npm 的按平台拆分二进制包（S1 下载源）{ name, size, sha256 }；
 *     `null` 表示老平台/小众平台（win32/ia32、linux-arm64 等）无 npm 包，自动跳 S1 只走 GitHub。
 */
const RELEASE_MANIFEST = JSON.parse(readFileSync(new URL('./cloudflared-release.json', import.meta.url), 'utf8'));
export const CLOUDFLARED_RELEASE = String(RELEASE_MANIFEST.version);
const RELEASE_BASE = `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_RELEASE}`;

// 多源下载策略（测试可注入覆盖）
export const DEFAULT_ATTEMPTS_PER_SOURCE = 3;
export const DEFAULT_BACKOFF_MS = [1000, 2000, 4000];

const ASSETS = RELEASE_MANIFEST.platforms;

/** 某资产的下载源列表（按优先级）：npmmirror → npmjs → GitHub。 */
export function buildSources(asset, version = CLOUDFLARED_RELEASE) {
  const sources = [];
  if (asset.npm?.name && Number(asset.npm.size) > 0 && asset.npm.sha256) {
    const tail = `${asset.npm.name}/-/${asset.npm.name}-${version}.tgz`;
    // 关键（2026-12-17 修复）：npm 平台包永远是 .tgz（内含 package/<bin>），
    // 与 GitHub 源可能是裸二进制不同。必须逐源标注 archive，否则 Windows/Linux
    // （asset.archive=null）会把 tgz 当裸 exe 校验、大小不符→换源→每源从头重下，
    // 面板表现就是「准备进度 0→100% 反复滚、越滚越慢」。
    sources.push({
      id: 'npmmirror', kind: 'npm', archive: 'tgz', url: `https://registry.npmmirror.com/${tail}`,
      size: asset.npm.size, sha256: asset.npm.sha256,
    });
    // 同一份 tarball 的官方 registry：npmmirror 尚未同步时仍有可用的 npm 通道
    sources.push({
      id: 'npmjs', kind: 'npm', archive: 'tgz', url: `https://registry.npmjs.org/${tail}`,
      size: asset.npm.size, sha256: asset.npm.sha256,
    });
  }
  sources.push({
    id: 'github', kind: 'github', archive: asset.archive || null, url: `${RELEASE_BASE}/${asset.file}`,
    size: asset.size, sha256: asset.sha256,
  });
  return sources;
}

/** 解析当前平台对应的资产。未知平台/架构返回 null（调用方降级为手动安装）。 */
export function resolveAsset({ platform = process.platform, arch = process.arch } = {}) {
  const byArch = ASSETS[platform];
  if (!byArch) return null;
  const asset = byArch[arch];
  if (!asset) return null;
  return { ...asset, url: `${RELEASE_BASE}/${asset.file}`, sources: buildSources(asset) };
}

/** home 解析：与 tunnel.mjs 的 findCloudflared 保持一致（USERPROFILE/HOME 优先）。 */
export function resolveHome(env = process.env) {
  return env.USERPROFILE || env.HOME || os.homedir();
}

/** 组件目录：与 tunnel.mjs 的 findCloudflared 保持同一路径约定。 */
export function componentBinDir({ home, version = CLOUDFLARED_RELEASE, env = process.env } = {}) {
  const base = home || resolveHome(env);
  return path.join(base, '.dsh', 'mobile-access', 'components', 'cloudflared', version);
}

/** 只读前 8 字节判魔数：别为了嗅探把 50MB 的二进制整个读进内存。 */
function readHead(file, bytes = 8) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * 可执行文件魔数嗅探。
 *
 * 为什么值得做：字节数与 HTTP 200 都只能证明「下载完整」，证明不了「这是本平台的可执行文件」。
 * macOS 的 .tgz 事故（把压缩包当二进制写盘）就是靠这条能立刻拦住。
 */
export function sniffBinary(buf, platform = process.platform) {
  if (!buf || buf.length < 4) return 'unknown';
  const want = platform === 'win32' ? 'pe' : platform === 'darwin' ? 'macho' : 'elf';
  const unix =
    buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46 ? 'elf'
      : buf[0] === 0x4d && buf[1] === 0x5a ? 'pe'
        : [0xfeedfacf, 0xfeedface, 0xcafebabe, 0xcefaedfe, 0xcffaedfe].includes(buf.readUInt32BE(0)) ? 'macho'
          : 'unknown';
  return unix === want ? want : unix;
}

/** 计算 Buffer 的 sha256（hex）。 */
export function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * 只查不装：组件目录里是否已有**可用**的二进制。
 *
 * 抽出来给安装任务启动时判断「无需下载」用——以前这段逻辑埋在 ensureCloudflared 内部，
 * 端点要么同步跑完整下载才能知道，要么另写一套判定，两边一旦漂移就会出现
 * 「面板说没装、网关却在复用」的鬼故事。
 *
 * 0.6.0 修正：macOS 装的是解包后的 Mach-O 二进制，大小应对比 `binSize`（而不是下载包
 * `size`——那是 .tgz 的压缩大小），否则每次复用判定都会被误判成「大小不对」而重下。
 */
export function findInstalledCloudflared({
  version = CLOUDFLARED_RELEASE,
  destDir,
  platform = process.platform,
  arch = process.arch,
  asset: assetOverride,
} = {}) {
  const asset = assetOverride || resolveAsset({ platform, arch });
  if (!asset) return null;
  const dir = destDir || componentBinDir({ version });
  const target = path.join(dir, asset.bin);
  if (!existsSync(target)) return null;

  // 大小吻合 + 魔数正确才复用（只看大小会把「上次写坏的 .tgz」当成装好了）
  const expected = asset.binSize > 0 ? asset.binSize : asset.size;
  const actual = statSync(target).size;
  if (expected > 0 && actual !== expected) return null;
  try {
    if (sniffBinary(readHead(target), platform) === 'unknown') return null;
  } catch {
    return null;
  }
  return { installed: true, executable: target, version, reused: true, size: actual };
}

/** 可被 signal 打断的等待（重试退避用）。 */
function sleepWithSignal(ms, signal) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('下载 cloudflared 已取消'), { code: 'DOWNLOAD_CANCELLED' }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('下载 cloudflared 已取消'), { code: 'DOWNLOAD_CANCELLED' }));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function removedFile(p) {
  try { if (existsSync(p)) unlinkSync(p); } catch { /* 尽力清理 */ }
}

function removePartial(partialPath, metaPath) {
  removedFile(partialPath);
  removedFile(metaPath);
}

function readPartialState(partialPath, metaPath, source) {
  try {
    if (!existsSync(partialPath) || !existsSync(metaPath)) return 0;
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    const key = `${source.id}|${source.url}|${source.sha256 || ''}|${source.size}`;
    if (meta?.key !== key) return 0;
    const size = statSync(partialPath).size;
    if (!(size > 0) || (source.size > 0 && size >= source.size)) return 0;
    return size;
  } catch {
    return 0;
  }
}

function writePartialMeta(metaPath, source) {
  try {
    writeFileSync(metaPath, JSON.stringify({
      key: `${source.id}|${source.url}|${source.sha256 || ''}|${source.size}`,
      source: source.id, url: source.url, size: source.size,
    }));
  } catch { /* meta 写失败只是失去续传能力，不挡下载 */ }
}

/**
 * 从单个源把原始包下载到 `.partial`（支持 Range 续传 + 流式进度）。
 * 返回 { raw, archiveSize }；网络失败时保留 `.partial` 供重试续传，校验类失败由调用方清理。
 */
async function downloadToPartial({
  source, partialPath, metaPath, asset, fetchImpl, signal, onProgress,
}) {
  const resumeAt = readPartialState(partialPath, metaPath, source);
  const headers = {};
  if (resumeAt > 0) {
    headers.Range = `bytes=${resumeAt}-`;
  } else {
    removePartial(partialPath, metaPath);
  }

  let res;
  try {
    res = await fetchImpl(source.url, { signal, headers });
  } catch (err) {
    const aborted = signal?.aborted || err?.name === 'AbortError';
    throw Object.assign(
      new Error(aborted ? '下载 cloudflared 已取消' : `下载 cloudflared 失败：${err?.message || err}`),
      { code: aborted ? 'DOWNLOAD_CANCELLED' : 'DOWNLOAD_FAILED', retryable: !aborted },
    );
  }

  // 416：服务端认为 Range 越界（本地 partial 失效），丢掉重来一次由外层重试处理
  if (res.status === 416 && resumeAt > 0) {
    removePartial(partialPath, metaPath);
    throw Object.assign(new Error('续传位置失效，将重新下载'), { code: 'RANGE_INVALID', retryable: true });
  }
  if (!res.ok) {
    const retryable = res.status >= 500 || res.status === 408 || res.status === 429;
    throw Object.assign(new Error(`下载 cloudflared 失败：HTTP ${res.status}`), {
      code: 'DOWNLOAD_FAILED', retryable, httpStatus: res.status,
    });
  }

  let offset = resumeAt;
  if (res.status === 206 && resumeAt > 0) {
    const range = res.headers?.get?.('content-range');
    if (range) {
      const m = /^bytes\s+(\d+)-/.exec(String(range));
      if (m && Number(m[1]) !== resumeAt) {
        removePartial(partialPath, metaPath);
        throw Object.assign(new Error('续传区间不匹配，将重新下载'), { code: 'RANGE_INVALID', retryable: true });
      }
    }
  } else {
    // 服务端忽略 Range（200）或本来就是全新下载：覆盖写
    offset = 0;
    removePartial(partialPath, metaPath);
  }
  writePartialMeta(metaPath, source);

  const total = source.size > 0 ? source.size : null;
  let fd;
  try {
    fd = openSync(partialPath, offset > 0 ? 'a' : 'w', 0o700);
  } catch (err) {
    throw Object.assign(new Error(`写入 cloudflared 临时文件失败：${err?.message || err}`), {
      code: 'WRITE_FAILED', retryable: false,
    });
  }

  let loaded = offset;
  try {
    if (typeof res.body?.getReader === 'function') {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        if (chunk.length) writeSync(fd, chunk);
        loaded += chunk.length;
        onProgress?.({
          loaded,
          total: total || loaded,
          percent: total ? Math.min(100, Math.round((loaded * 100) / total)) : null,
          source: source.id,
        });
      }
    } else {
      // 注入式 mock fetch（测试）与非标准运行时可能没有 stream：保留原路径。
      const rawChunk = Buffer.from(await res.arrayBuffer());
      if (rawChunk.length) writeSync(fd, rawChunk);
      loaded += rawChunk.length;
      onProgress?.({
        loaded,
        total: total || loaded,
        percent: total ? Math.min(100, Math.round((loaded * 100) / total)) : 100,
        source: source.id,
      });
    }
  } catch (err) {
    const aborted = signal?.aborted || err?.name === 'AbortError';
    throw Object.assign(
      new Error(aborted
        ? '下载 cloudflared 已取消'
        : `读取 cloudflared 内容失败：${err?.message || err}`),
      { code: aborted ? 'DOWNLOAD_CANCELLED' : 'DOWNLOAD_FAILED', retryable: !aborted },
    );
  } finally {
    try { closeSync(fd); } catch { /* 已关闭 */ }
  }

  const actual = statSync(partialPath).size;
  if (source.size > 0 && actual !== source.size) {
    // 下载不完整：保留 partial 以便下次 Range 续传（服务端提前断开常见于慢网络）
    throw Object.assign(
      new Error(`cloudflared 大小校验失败：期望 ${source.size}，实际 ${actual}`),
      { code: 'SIZE_MISMATCH', retryable: true },
    );
  }
  const raw = readFileSync(partialPath);
  if (source.sha256) {
    const digest = sha256Hex(raw);
    if (digest !== source.sha256) {
      removePartial(partialPath, metaPath);
      throw Object.assign(
        new Error(`cloudflared 完整性校验失败（sha256 不匹配，来源 ${source.id}）`),
        { code: 'HASH_MISMATCH', retryable: false },
      );
    }
  }
  return { raw, archiveSize: raw.length };
}

/**
 * 把原始包转成目标二进制并校验大小/魔数（不落目标文件）。
 *
 * 归档类型必须按「本次下载源」判定，不能只看 asset.archive：
 * asset.archive 描述的是 GitHub 发布资产（Windows/Linux 是裸 exe、macOS 是 tgz），
 * 而 npm 平台包无论哪个平台都是 tgz。若统一按 asset.archive 判，Windows/Linux 的
 * npm 源（tgz）会被当裸二进制 → 大小/魔数校验必挂 → 换源重下（2026-12-17 实测 bug）。
 * 兼容：源未带 archive 字段时回退到 asset.archive，保持旧调用/测试语义。
 */
function verifyAndExtract({ raw, asset, platform, source }) {
  let bin = raw;
  const archive = source && 'archive' in source ? source.archive : asset.archive;
  if (archive === 'tgz') {
    try {
      bin = extractTgzEntry(raw, asset.bin);
    } catch (err) {
      // 归档结构错误不重试同源（重下同一份坏包没有意义），直接换源
      err.retryable = false;
      throw err;
    }
  }
  const expectedBin = asset.binSize > 0 ? asset.binSize : asset.size;
  if (expectedBin > 0 && bin.length !== expectedBin) {
    throw Object.assign(
      new Error(`cloudflared 二进制大小不符：期望 ${expectedBin}，实际 ${bin.length}`),
      { code: 'BINARY_SIZE_MISMATCH', retryable: false },
    );
  }
  if (sniffBinary(bin, platform) !== asset.magic) {
    throw Object.assign(new Error(`cloudflared 二进制格式不符（期望 ${asset.magic}）`), {
      code: 'BAD_BINARY', retryable: false,
    });
  }
  return bin;
}

/**
 * 确保 cloudflared 二进制存在于组件目录。
 *
 * 返回 { installed, executable, version, reused, source? }。
 * - `sources`：可注入下载源列表（默认 asset.sources：npmmirror → npmjs → GitHub）
 * - `asset`：测试注入（默认 resolveAsset）
 * - fetchImpl / signal / onProgress / onPhase：同旧版；进度附带 `source` 字段
 * - attemptsPerSource / backoffMs / sleepImpl：重试策略，测试可置 0 加速
 */
export async function ensureCloudflared({
  version = CLOUDFLARED_RELEASE,
  destDir,
  platform = process.platform,
  arch = process.arch,
  asset: assetOverride,
  fetchImpl = globalThis.fetch,
  signal,
  onProgress,
  onPhase,
  sources: sourcesOverride,
  attemptsPerSource = DEFAULT_ATTEMPTS_PER_SOURCE,
  backoffMs = DEFAULT_BACKOFF_MS,
  sleepImpl = sleepWithSignal,
  onSourceFailed,
} = {}) {
  const asset = assetOverride || resolveAsset({ platform, arch });
  if (!asset) {
    const err = new Error(`暂不支持自动安装：${platform}/${arch} 无官方构建`);
    err.code = 'UNSUPPORTED_PLATFORM';
    throw err;
  }
  const dir = destDir || componentBinDir({ version });
  const target = path.join(dir, asset.bin);

  // 残缺或格式不对：删掉重下（旧版把 .tgz 当二进制写坏的机器靠这一步自愈）
  if (findInstalledCloudflared({ version, destDir: dir, platform, arch, asset })) {
    return { installed: true, executable: target, version, reused: true, size: statSync(target).size };
  }
  try { if (existsSync(target)) unlinkSync(target); } catch { /* 落到下面覆盖写 */ }

  if (typeof fetchImpl !== 'function') {
    const err = new Error('当前运行时不支持下载，请手动安装 cloudflared');
    err.code = 'NO_FETCH';
    throw err;
  }

  const sources = (sourcesOverride || asset.sources || buildSources(asset, version)).filter(Boolean);
  if (!sources.length) {
    const err = new Error('没有可用的 cloudflared 下载源');
    err.code = 'NO_SOURCE';
    throw err;
  }

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const partialPath = `${target}.partial`;
  const metaPath = `${target}.partial.json`;
  const writingPath = `${target}.writing`;
  const failures = [];

  for (const source of sources) {
    let srcErr = null;
    for (let attempt = 1; attempt <= Math.max(1, attemptsPerSource); attempt += 1) {
      if (signal?.aborted) {
        const err = new Error('下载 cloudflared 已取消');
        err.code = 'DOWNLOAD_CANCELLED';
        throw err;
      }
      try {
        onPhase?.('downloading', { source: source.id, attempt });
        const { raw, archiveSize } = await downloadToPartial({
          source, partialPath, metaPath, asset, fetchImpl, signal, onProgress,
        });
        onPhase?.('verifying', { source: source.id, attempt });
        const bin = verifyAndExtract({ raw, asset, platform, source });
        try {
          writeFileSync(writingPath, bin, { mode: 0o700 });
          renameSync(writingPath, target);
          // Windows 的 chmod 只认读写位；POSIX 补执行位
          try { chmodSync(target, 0o755); } catch { /* Windows 忽略 */ }
        } catch (err) {
          removedFile(writingPath);
          throw Object.assign(new Error(`写入 cloudflared 失败：${err?.message || err}`), {
            code: 'WRITE_FAILED', retryable: false,
          });
        }
        removePartial(partialPath, metaPath);
        return {
          installed: true,
          executable: target,
          version,
          reused: false,
          size: bin.length,
          archiveSize,
          source: source.id,
        };
      } catch (err) {
        srcErr = err;
        const canceled = err?.code === 'DOWNLOAD_CANCELLED' || signal?.aborted;
        if (canceled) {
          const e = new Error('下载 cloudflared 已取消');
          e.code = 'DOWNLOAD_CANCELLED';
          throw e;
        }
        // 同源重试只对可恢复错误（网络/5xx/不完整/续传失效）有意义
        const retryable = err?.retryable !== false;
        // 完整性/大小/格式类失败：丢弃 partial，避免下次续传坏数据
        if (!retryable) removePartial(partialPath, metaPath);
        const more = attempt < attemptsPerSource && retryable;
        if (more) {
          const delay = backoffMs[Math.min(attempt - 1, backoffMs.length - 1)] ?? 0;
          try {
            await sleepImpl(delay, signal);
          } catch {
            const e = new Error('下载 cloudflared 已取消');
            e.code = 'DOWNLOAD_CANCELLED';
            throw e;
          }
          continue;
        }
        break;
      }
    }
    failures.push({
      source: source.id, url: source.url,
      code: srcErr?.code || 'INSTALL_FAILED', message: srcErr?.message || '下载失败',
    });
    onSourceFailed?.({ source, error: srcErr, failures });
    // 换源前清理本源的残留（错源 partial 不能给下一个源续传）
    removePartial(partialPath, metaPath);
  }

  const last = failures[failures.length - 1];
  const err = new Error(`cloudflared 自动下载失败（已尝试 ${failures.length} 个下载源）：${last?.message || '未知错误'}`);
  err.code = 'ALL_SOURCES_FAILED';
  err.attempts = failures;
  err.lastCode = last?.code || null;
  throw err;
}
