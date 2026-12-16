// cloudflared-install-job.mjs — cloudflared 下载任务的单例状态机
//
// 为什么要有这一层：原来 POST /tunnel/install-cloudflared 同步等 res.arrayBuffer()，
// Windows 53MB 在慢网络下要十几分钟，面板 240 秒超时后只看到「安装失败」，
// 用户主观就是「点了没反应」。现在 POST 只**启动**任务并立刻返回，面板轮询真实字节进度。
//
// 0.6.0（B+ 静默下载）：
// - 缺依赖时插件启动 / 打开面板即可后台预热，不需要用户先点按钮；
// - 状态：downloading → verifying → done / failed / canceled（旧版只有笼统的 running）；
// - 多源（npmmirror → npmjs → GitHub）+ 单源重试 + Range 续传都在 ensureCloudflared 内完成；
// - 后台任务**不设总时长上限**（只有「连续无字节」心跳超时），避免慢网络被假死掐断；
// - 心跳 45 秒：慢但持续下载不算超时；连续 45 秒没收到字节才算卡死。
//
// 边界：
// 1. 单例：同一时刻只有一个下载任务；重复启动复用同一个 job，不并发抢同一文件。
// 2. 可取消：用户点取消 → abort fetch，状态变 canceled（已下部分保留供下次续传，不落正式文件）。
// 3. 不放松校验：实际下载仍走 ensureCloudflared（多源 + sha256 + 字节数 + 魔数）。

import { ensureCloudflared, findInstalledCloudflared, resolveAsset, CLOUDFLARED_RELEASE } from './cloudflared-install.mjs';

const DEFAULT_IDLE_MS = 45 * 1000;       // 连续 45 秒零字节视为卡死
const ACTIVE_STATES = new Set(['downloading', 'verifying', 'running']);

let current = null;

function publicStatus() {
  if (!current) return { state: 'idle' };
  return {
    state: current.state,
    jobId: current.jobId,
    loaded: current.loaded,
    total: current.total,
    percent: current.percent,
    version: current.version || CLOUDFLARED_RELEASE,
    source: current.source || null,
    downloadUrl: current.downloadUrl,
    error: current.error,
    reused: current.reused,
    startedAt: current.startedAt,
    updatedAt: current.updatedAt,
  };
}

/** 面板轮询用：只读快照，绝不外泄 controller / result 等内部对象。 */
export function installStatus() {
  return publicStatus();
}

/** 是否有进行中的下载任务（预热与面板决定是否展示进度的判据）。 */
export function isInstalling() {
  return Boolean(current && ACTIVE_STATES.has(current.state));
}

/**
 * 启动（或复用）安装任务。
 * @param {object} [opts]
 * @param {function} [opts.fetchImpl]  测试注入
 * @param {function} [opts.onSuccess] 装好后回填开通器的可执行路径
 * @param {number} [opts.totalMs]     总超时（0/null = 不限制，仅靠心跳）
 * @param {number} [opts.idleMs]      无字节心跳超时
 * @param {number} [opts.attemptsPerSource] 单源重试次数
 * @param {number[]} [opts.backoffMs] 重试退避
 * @param {object[]} [opts.sources]   测试注入下载源
 * @param {object} [opts.asset]       测试注入资产描述
 */
export function startInstall({
  fetchImpl, onSuccess, destDir, platform, arch,
  totalMs = 0, idleMs = DEFAULT_IDLE_MS,
  attemptsPerSource, backoffMs, sleepImpl, sources, asset: assetOverride, onPhase,
} = {}) {
  const asset = assetOverride || resolveAsset({ platform, arch });
  const versionInfo = { version: CLOUDFLARED_RELEASE, downloadUrl: asset?.url || null };

  // 已装好就直接复用，不启动任何任务（幂等语义与旧同步端点一致）
  const installed = findInstalledCloudflared({ destDir, platform, arch, asset: assetOverride });
  if (installed) {
    try { onSuccess?.(installed); } catch { /* 回填失败不影响「已安装」结论 */ }
    return { started: false, installed: true, reused: true, result: installed, ...versionInfo };
  }
  if (!asset) {
    const err = new Error('暂不支持自动安装：当前平台无 cloudflared 官方构建');
    err.code = 'UNSUPPORTED_PLATFORM';
    throw err;
  }
  if (current && ACTIVE_STATES.has(current.state)) {
    return { started: true, ...publicStatus() };
  }

  const controller = new AbortController();
  const jobId = `install-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const firstSource = (Array.isArray(sources) && sources[0]?.id) || asset.sources?.[0]?.id || null;
  current = {
    jobId,
    state: 'downloading',
    loaded: 0,
    total: (Array.isArray(sources) ? sources[0]?.size : asset.sources?.[0]?.size) || asset.size,
    percent: 0,
    version: CLOUDFLARED_RELEASE,
    source: firstSource,
    downloadUrl: asset.url,
    error: null,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    controller,
    abortReason: null,
  };
  const job = current;

  // 心跳：每收到一个 chunk / 切换阶段就顺延；慢但不停不算超时。
  let idleTimer = null;
  const bumpIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      job.abortReason = 'idle';
      controller.abort(new Error('下载停滞'));
    }, idleMs);
    idleTimer.unref?.();
  };
  let totalTimer = null;
  if (Number(totalMs) > 0) {
    totalTimer = setTimeout(() => {
      job.abortReason = 'timeout';
      controller.abort(new Error('下载总时长超限'));
    }, Number(totalMs));
    totalTimer.unref?.();
  }
  bumpIdle();

  void ensureCloudflared({
    destDir, platform, arch,
    asset: assetOverride,
    sources,
    attemptsPerSource, backoffMs, sleepImpl,
    signal: controller.signal,
    fetchImpl,
    onPhase: (phase, info) => {
      if (!ACTIVE_STATES.has(job.state)) return;
      job.state = phase === 'verifying' ? 'verifying' : 'downloading';
      if (info?.source) job.source = info.source;
      job.updatedAt = Date.now();
      bumpIdle();
      onPhase?.(phase, info);
    },
    onProgress: ({ loaded, total, percent, source }) => {
      job.loaded = loaded;
      job.total = total || job.total;
      job.percent = percent ?? null;
      if (source) job.source = source;
      job.updatedAt = Date.now();
      bumpIdle();
    },
  }).then((result) => {
    job.state = 'done';
    job.percent = 100;
    job.total = result.archiveSize || job.total;
    job.source = result.source || job.source;
    job.updatedAt = Date.now();
    job.result = result;
    try { onSuccess?.(result); } catch { /* 同上 */ }
  }).catch((err) => {
    if (job.abortReason === 'user') {
      job.state = 'canceled';
      job.error = { code: 'DOWNLOAD_CANCELLED', message: '已取消下载' };
    } else {
      job.state = 'failed';
      const timedOut = job.abortReason === 'idle' || job.abortReason === 'timeout';
      job.error = {
        code: timedOut ? 'DOWNLOAD_TIMEOUT' : (err?.code || 'INSTALL_FAILED'),
        message: timedOut
          ? '下载超时：网络长时间没有数据。可稍后重试，或改用手动安装指引。'
          : (err?.message || '自动安装失败'),
      };
    }
    job.updatedAt = Date.now();
  }).finally(() => {
    if (idleTimer) clearTimeout(idleTimer);
    if (totalTimer) clearTimeout(totalTimer);
  });

  return { started: true, jobId, ...publicStatus() };
}

/** 取消正在进行的下载；无任务或已结束返回 canceled:false。 */
export function cancelInstall() {
  if (!current || !ACTIVE_STATES.has(current.state)) {
    return { canceled: false, ...publicStatus() };
  }
  current.abortReason = 'user';
  current.controller.abort(new Error('用户取消下载'));
  return { canceled: true, ...publicStatus() };
}

/** 仅供测试隔离：清空单例状态，避免用例互相污染。 */
export function resetInstallJobForTest() {
  if (current && ACTIVE_STATES.has(current.state)) {
    try { current.controller.abort(new Error('测试结束')); } catch { /* 尽力 */ }
  }
  current = null;
}
