// push.mjs — 远程推送中继客户端（Phase B / 方案 T7）
//
// 分工（不许越界）：
//   · **中继**（services/push-relay，Cloudflare Worker）持有 APNs .p8，负责签 JWT 投递；
//   · **网关**只做两件事：把手机上报的 apnsToken/previewKey 注册到中继，
//     在「待你决定 / 任务完成」时把事件上报给中继。**永不接触 .p8**。
//   · **手机**持有 previewKey，NSE 用同一把密钥解密密封预览。
//
// 密封预览契约（必须与 ios/Shared/DSHPushCrypto.swift 逐字节一致）：
//   密钥 32 字节 → 64 位 hex；密文 = AES-256-GCM combined（nonce12 + ct + tag16）→ base64；
//   明文 = UTF-8 JSON `{"t":标题,"b":正文}`。加密失败**不发明文**，宁可不推。
//
// 持久化：只存 capabilityToken / previewKey / desktopId。
// **不存 apnsToken**——注册成功后网关不再需要它，少存一份就少一份泄露面；
// 令牌轮换由手机下次 hello 重新上报即可。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const STATE_VERSION = 1;
const REQUEST_TIMEOUT_MS = 8000;
// 本地限频：中继也有 20/分钟，但本地先拦可以省一次网络往返，
// 也避免桌面端因循环触发事件把中继打到 429。
const LOCAL_MAX_PER_MIN = 20;
const LOCAL_WINDOW_MS = 60_000;

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

export function sealPreview(previewKeyHex, { title = '', body = '' } = {}) {
  const key = Buffer.from(String(previewKeyHex || ''), 'hex');
  if (key.length !== 32) throw new Error('previewKey 必须是 32 字节（64 位 hex）');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plain = Buffer.from(JSON.stringify({ t: String(title), b: String(body) }), 'utf8');
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  // combined = nonce || ciphertext || tag —— 与 CryptoKit 的 SealedBox.combined 同序。
  return Buffer.concat([iv, ct, tag]).toString('base64');
}

/** 解密只给测试用：线上没有任何路径需要解开自己的密文。 */
export function openPreview(previewKeyHex, combinedB64) {
  const key = Buffer.from(String(previewKeyHex || ''), 'hex');
  const buf = Buffer.from(String(combinedB64 || ''), 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(buf.length - 16);
  const ct = buf.subarray(12, buf.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  return JSON.parse(plain);
}

function loadState(file, log) {
  if (!file) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    return raw;
  } catch (err) {
    if (err.code !== 'ENOENT') log(`push  状态文件读取失败，按未注册处理：${err.message}`);
    return null;
  }
}

export function createPushService({
  file = null,
  endpoint = null,
  relayToken = null,
  log = () => {},
  clock = () => Date.now(),
  fetchImpl = (...args) => globalThis.fetch(...args),
  desktopName = () => '',
  hostId = () => '',
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  let state = loadState(file, log) || null;
  const deliveries = []; // 仅内存：最近投递时间戳，用于本地限频与面板展示

  const persist = () => {
    if (!file) return;
    try {
      const dir = path.dirname(file);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(state ?? {}, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (err) {
      log(`push  状态落盘失败：${err.message}`);
    }
  };

  const ensureDesktopId = () => {
    if (state?.desktopId) return state.desktopId;
    const id = `desk_${crypto.randomBytes(6).toString('hex')}`;
    state = { ...(state || {}), version: STATE_VERSION, desktopId: id };
    persist();
    return id;
  };

  const post = async (pathName, body) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    try {
      const headers = { 'content-type': 'application/json' };
      if (relayToken) headers['x-dsh-relay-token'] = relayToken;
      const res = await fetchImpl(`${endpoint}${pathName}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
        redirect: 'manual',
      });
      let payload = null;
      try { payload = await res.json(); } catch { /* 非 JSON 也要给出状态 */ }
      return { ok: res.ok, status: res.status, body: payload };
    } catch (err) {
      return { ok: false, status: 0, body: null, error: err?.name === 'AbortError' ? 'timeout' : (err?.message || 'network') };
    } finally {
      clearTimeout(timer);
    }
  };

  const failWith = (reason, detail = '') => {
    if (state) {
      state.lastError = { reason, detail, at: new Date(clock()).toISOString() };
      persist();
    }
    log(`push  ${reason}${detail ? ` ${detail}` : ''}`);
    return { ok: false, reason, detail };
  };

  return {
    get configured() { return Boolean(endpoint); },
    get registered() { return Boolean(state?.capabilityToken && state?.previewKey); },

    /**
     * 手机上报 APNs token + previewKey 后调用。capabilityToken 由**网关**生成：
     * 它是「桌面端 → 中继」的凭据，不经过手机，少一个泄露环节。
     */
    async register({ apnsToken, previewKey, installId } = {}) {
      if (!endpoint) return { ok: false, reason: 'not_configured' };
      if (!apnsToken || !/^[0-9a-f]{64}$/i.test(String(apnsToken))) return { ok: false, reason: 'bad_apns_token' };
      if (!previewKey || !/^[0-9a-f]{64}$/i.test(String(previewKey))) return { ok: false, reason: 'bad_preview_key' };
      if (!installId) return { ok: false, reason: 'missing_install_id' };

      ensureDesktopId();
      // 已有凭据就复用：重复注册不该让已在途的事件失效。
      const capabilityToken = state.capabilityToken || `cap_${crypto.randomBytes(24).toString('hex')}`;
      const res = await post('/v1/devices', {
        installId,
        apnsToken: String(apnsToken).toLowerCase(),
        previewKey: String(previewKey).toLowerCase(),
        capabilityToken,
      });
      // Worker 的业务错误放在 code 里（不是 error）；不带上它，面板只会显示
      // 「relay_rejected / HTTP 502」，把 BadCollapseId 这类真实原因全吞掉。
      const detail = `HTTP ${res.status} ${res.body?.error ?? res.body?.code ?? ''}`.trim();
      if (!res.ok) return failWith('relay_rejected', detail);

      state = {
        ...state,
        version: STATE_VERSION,
        capabilityToken,
        previewKey: String(previewKey).toLowerCase(),
        installId,
        registeredAt: new Date(clock()).toISOString(),
        lastError: null,
      };
      persist();
      log(`push  设备已注册 install=${installId.slice(0, 8)}…`);
      return { ok: true };
    },

    /** 解除注册：只清本地凭据。中继侧记录会随 410 或 TTL 自然淘汰，不额外调接口。 */
    unregister() {
      if (state) {
        state = { version: STATE_VERSION, desktopId: state.desktopId ?? null };
        persist();
      }
      deliveries.length = 0;
      log('push  已解除本机推送注册');
      return { ok: true };
    },

    /**
     * 上报一个事件。**永不抛错**：推送是尽力而为的旁路，
     * 它失败绝不能影响任务流或 WS 扇出。
     */
    async notify({ kind, taskId, todoId = null, title = '', body = '' } = {}) {
      if (!endpoint) return { ok: false, reason: 'not_configured' };
      if (!this.registered) return { ok: false, reason: 'not_registered' };
      if (!taskId || (kind !== 'attention' && kind !== 'completed')) return { ok: false, reason: 'bad_event' };

      const now = clock();
      while (deliveries.length && now - deliveries[0] > LOCAL_WINDOW_MS) deliveries.shift();
      if (deliveries.length >= LOCAL_MAX_PER_MIN) return { ok: false, reason: 'local_rate_limited' };

      let sealedPreview;
      try {
        sealedPreview = sealPreview(state.previewKey, { title, body });
      } catch (err) {
        // 加密失败不发明文（宁可占位文案），也不阻断调用方。
        return failWith('seal_failed', err.message);
      }

      const res = await post('/v1/events', {
        capabilityToken: state.capabilityToken,
        desktopId: state.desktopId,
        taskId,
        ...(todoId ? { todoId } : {}),
        kind,
        sealedPreview,
        desktopName: desktopName() || hostId() || '',
      });
      // Worker 的业务错误放在 code 里（不是 error）；不带上它，面板只会显示
      // 「relay_rejected / HTTP 502」，把 BadCollapseId 这类真实原因全吞掉。
      const detail = `HTTP ${res.status} ${res.body?.error ?? res.body?.code ?? ''}`.trim();
      if (!res.ok) return failWith('relay_rejected', detail);

      deliveries.push(now);
      state.lastDeliveryAt = new Date(now).toISOString();
      state.lastError = null;
      persist();
      return { ok: true, deduped: Boolean(res.body?.deduped) };
    },

    /** 面板展示用快照。不含 previewKey / capabilityToken。 */
    snapshot() {
      return {
        configured: Boolean(endpoint),
        registered: Boolean(state?.capabilityToken && state?.previewKey),
        registeredAt: state?.registeredAt ?? null,
        lastDeliveryAt: state?.lastDeliveryAt ?? null,
        lastError: state?.lastError ?? null,
        // 中继地址只给主机名，面板不需要完整 URL，也不该把它当可点链接。
        relayHost: endpoint ? safeHost(endpoint) : null,
      };
    },
  };
}

function safeHost(url) {
  try { return new URL(url).host; } catch { return null; }
}

function clip(text, max = 120) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * 宿主事件 → 推送内容。返回 null 表示「这条事件不值得打扰用户」。
 *
 * 只认两种，且都必须带任务号（中继按 taskId 去重/折叠）：
 *   · todo pending + type=approval → 锁屏待批（attention，带 category）
 *   · state completed/done        → 任务完成（completed）
 * 其它（日志、产物、运行中状态）一律不推——手机通知不是事件流镜像。
 */
export function notificationForFrame({ taskId, kind, data } = {}) {
  if (!taskId) return null;
  if (kind === 'todo' && data?.state === 'pending' && data?.type === 'approval') {
    return {
      kind: 'attention',
      taskId,
      todoId: data.todoId ?? null,
      title: '有请求等待你的决定',
      body: clip(data.prompt) || '电脑上有一项操作需要你确认。',
    };
  }
  if (kind === 'state' && (data?.status === 'completed' || data?.status === 'done')) {
    return {
      kind: 'completed',
      taskId,
      todoId: null,
      title: '任务已完成',
      body: '电脑上的一项任务已完成。',
    };
  }
  return null;
}
