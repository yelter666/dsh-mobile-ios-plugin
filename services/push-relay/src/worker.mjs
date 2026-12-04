// DSH 推送中继 —— Cloudflare Worker 版（2026-12-02 落地代码，部署待 Cloudflare 账号）。
//
// 职责：桌面端（gateway，另一会话落地 push-notifier.mjs）只出站上报事件，
// 本 Worker 负责：签 ES256 JWT（.p8）→ 直连 APNs 投递 → 密封预览 → 去重限频。
// 中继**持有** .p8（以 Worker Secret 形式注入），桌面端永不持有。
//
// 端点：
//   POST /v1/devices  设备注册  { installId, apnsToken, previewKey, capabilityToken }
//   POST /v1/events   事件上报  { capabilityToken, desktopId, taskId, todoId?, kind,
//                                 sealedPreview, desktopName }
//   GET  /healthz     健康检查（不回任何密钥信息）
//
// APNs 载荷契约（与 ios/Shared/DSHPushCrypto.swift、NSE 严格一致）：
//   · aps.alert 的 title/body 为占位文案；sealedPreview = AES-256-GCM combined
//     （nonce12 + ct + tag16，base64）→ JSON {"t","b"}，密钥 hex 随配对下发。
//   · taskId / todoId 放 aps **外层** → iOS 直接放进 userInfo 根级，App 现有解析不改。
//   · 只有 kind=attention 且 todoId 非空才带 "category": "dsh.approval"（锁屏按钮）。
//   · 必须 "mutable-content": 1，NSE 才会介入解密。
//
// workerd 已知坑（Hermex 踩坑记录，勿重踩）：
//   · fetch 直连 api.push.apple.com 可行（HTTP/2 由平台处理）；
//   · AbortSignal.timeout **不支持**，超时用 AbortController + setTimeout 手工实现；
//   · redirect: 'error' 被拒，用 redirect: 'manual'；
//   · capability URL 必须关访问日志（wrangler.toml analytics 不记录 body）。

const APNS_HOSTS = {
  development: 'https://api.sandbox.push.apple.com',
  production: 'https://api.push.apple.com',
};

// APNS_ENVIRONMENT 三态：
//   production / development —— 锁死单环境（自托管、只发内测包时用）；
//   auto（默认）—— 先打 production，APNs 回 BadDeviceToken 说明「这个令牌不属于
//                  这个环境」，立刻换另一个环境重试一次，并把命中的环境记进 KV。
//
// 为什么要 auto：同一个中继要同时服务 Xcode ⌘R 的 Debug 包（sandbox 令牌）和
// TestFlight/App Store 包（production 令牌），环境写死必然有一边永远收不到——
// 而收不到时面板只会显示「已投递」，排查代价极高。
const ENV_MISMATCH_REASON = 'BadDeviceToken';

export default {
  async fetch(request, env, ctx) {
    return handleRequest(request, env, ctx);
  },
};

/**
 * 路由入口（独立导出，便于本地测试注入 postApns/signApnsJwt）。
 *
 * 可选闸门：env.RELAY_TOKEN 存在时，注册与上报都必须带
 * `x-dsh-relay-token` 网关头。不配就是不校验（自托管场景少一道配置）；
 * 分发场景建议配上，避免任何人都能往本项目注册设备。
 */
export async function handleRequest(request, env, deps = {}) {
  const url = new URL(request.url);
  if (request.method === 'GET' && url.pathname === '/healthz') {
    // 健康检查只回「活着 + 环境」，绝不回任何密钥/令牌信息。
    return json({ ok: true, apns: env.APNS_ENVIRONMENT ?? 'auto' });
  }
  const isBusiness = url.pathname === '/v1/devices' || url.pathname === '/v1/events';
  if (isBusiness && env.RELAY_TOKEN) {
    const got = request.headers.get('x-dsh-relay-token') ?? '';
    if (!timingSafeEqual(got, env.RELAY_TOKEN)) return json({ error: 'unauthorized' }, 401);
  }
  if (request.method === 'POST' && url.pathname === '/v1/devices') return onDevice(request, env);
  if (request.method === 'POST' && url.pathname === '/v1/events') return onEvent(request, env, deps);
  return json({ error: 'not_found' }, 404);
}

/** 定长比较：不因提前返回泄露令牌前缀（长度先归一）。 */
function timingSafeEqual(a, b) {
  const x = String(a);
  const y = String(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i += 1) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

// ---- 设备注册 ----
// capabilityToken 由配对流程生成（一机一 token），previewKey 是密封预览的对称密钥。
// 都落 KV：设备令牌按 installId 索引，事件上报时按 capabilityToken 反查。
async function onDevice(request, env) {
  const body = await readJson(request);
  if (!body) return json({ error: 'bad_json' }, 400);
  const { installId, apnsToken, previewKey, capabilityToken } = body;
  if (!installId || !apnsToken || !previewKey || !capabilityToken) {
    return json({ error: 'missing_field' }, 400);
  }
  await env.DEVICES.put(`cap:${capabilityToken}`, JSON.stringify({ installId, apnsToken, previewKey }), {
    metadata: { updatedAt: Date.now() },
  });
  await env.DEVICES.put(`dev:${installId}`, capabilityToken);
  // 令牌换了（重装 / 换机 / Debug→TestFlight 换包），环境缓存必须作废，
  // 否则会拿着新令牌去旧环境打，白白多一次 BadDeviceToken。
  await env.DEVICES.delete(`env:${installId}`);
  return json({ ok: true });
}

// ---- 事件上报 → APNs ----
async function onEvent(request, env, deps = {}) {
  const body = await readJson(request);
  if (!body) return json({ error: 'bad_json' }, 400);
  const { capabilityToken, desktopId, taskId, todoId, kind, sealedPreview, desktopName } = body;
  if (!capabilityToken || !taskId || !kind) return json({ error: 'missing_field' }, 400);
  if (kind !== 'attention' && kind !== 'completed') return json({ error: 'bad_kind' }, 400);

  const deviceJson = await env.DEVICES.get(`cap:${capabilityToken}`);
  if (!deviceJson) return json({ error: 'unknown_device' }, 403);
  const device = JSON.parse(deviceJson);

  // 去重：同 taskId+todoId+kind 的事件只投一次（桌面端重试 / WS 重放防护）。
  const dedupeKey = `evt:${taskId}:${todoId ?? '-'}:${kind}`;
  if (await env.DEVICES.get(dedupeKey)) return json({ ok: true, deduped: true });

  // 限频：同一设备每分钟最多 20 条，超出直接 429，绝不放大成轰炸。
  const rate = await rateLimit(env, device.installId, 20, 60_000);
  if (!rate.allowed) return json({ error: 'rate_limited', retryAfterMs: rate.retryAfterMs }, 429);

  const alert = placeholderAlert(kind, desktopName);
  const payload = {
    aps: {
      alert,
      'mutable-content': 1,
      sound: 'default',
      ...(kind === 'attention' && todoId ? { category: 'dsh.approval' } : {}),
    },
    // aps 外层 → userInfo 根级，App 侧 didReceive 现有解析直接可用。
    taskId,
    ...(todoId ? { todoId } : {}),
    kind,
    ...(sealedPreview ? { sealedPreview } : {}),
  };

  const sign = deps.signApnsJwt ?? signApnsJwt;
  const deliver = deps.postApns ?? postApns;
  const jwt = await sign(env);

  // 环境顺序：命过环境就地优先，未知则 production 先（TestFlight 是主分发形态）。
  const cachedEnv = await env.DEVICES.get(`env:${device.installId}`);
  let result = { ok: false, status: 0, reason: 'network' };
  let usedEnv = null;
  for (const candidate of envOrder(env, cachedEnv)) {
    usedEnv = candidate;
    result = await deliver(env, jwt, device.apnsToken, payload, candidate);
    if (result.ok) break;
    // 只有「令牌与环境不匹配」才值得换环境重试一次；其余（410 / Topic 错 /
    // JWT 过期 / 网络）换环境只是白打一次，还会掩盖真实原因。
    if (result.reason !== ENV_MISMATCH_REASON) break;
  }

  if (result.ok) {
    await env.DEVICES.put(dedupeKey, '1', { expirationTtl: 600 });
    // 记住命中的环境（30 天），下次一条命中，不再多打一次失败请求。
    await env.DEVICES.put(`env:${device.installId}`, usedEnv, { expirationTtl: 30 * 24 * 3600 });
    return json({ ok: true, deliveredAt: new Date().toISOString() });
  }
  // 设备令牌失效（410）时顺手摘除注册，避免每次都打一堵墙。
  if (result.status === 410) await env.DEVICES.delete(`cap:${capabilityToken}`);
  return json({ ok: false, code: result.reason ?? `apns_${result.status}` }, 502);
}

/**
 * 该打哪个环境、按什么顺序。
 *  - 配了具体环境 → 单元素，绝不回退（自托管场景要确定性）；
 *  - auto → 已缓存环境优先，另一个兜底。
 */
function envOrder(env, cachedEnv) {
  const configured = env.APNS_ENVIRONMENT ?? 'auto';
  if (configured !== 'auto') return [configured];
  const first = cachedEnv === 'development' ? 'development' : 'production';
  return [first, first === 'production' ? 'development' : 'production'];
}

// ---- APNs ----

async function signApnsJwt(env) {
  const claims = { iss: env.APNS_TEAM_ID, iat: Math.floor(Date.now() / 1000) };
  const enc = (obj) => btoa(JSON.stringify(obj)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  const input = `${enc({ alg: 'ES256', kid: env.APNS_KEY_ID })}.${enc(claims)}`;
  const key = await crypto.subtle.importKey(
    'pkcs8', pemToDer(env.APNS_PRIVATE_KEY),
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']
  );
  // WebCrypto 的 ECDSA 签名本身就是 r||s（IEEE P1363）——正是 APNs 要的格式。
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(input));
  return `${input}.${btoa(String.fromCharCode(...new Uint8Array(sig))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')}`;
}

async function postApns(env, jwt, deviceToken, payload, envName = env.APNS_ENVIRONMENT ?? 'auto') {
  const host = APNS_HOSTS[envName === 'development' ? 'development' : 'production'];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(`${host}/3/device/${deviceToken}`, {
      method: 'POST',
      headers: {
        authorization: `bearer ${jwt}`,
        'apns-topic': env.APNS_TOPIC,
        'apns-push-type': 'alert',
        'apns-priority': '10',
        'apns-collapse-id': collapseId(payload),
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
      redirect: 'manual', // workerd 拒绝 'error'（Hermex 踩坑）
    });
    if (res.status === 200) return { ok: true };
    const bodyText = await res.text();
    let reason;
    try { reason = JSON.parse(bodyText).reason; } catch { reason = bodyText.slice(0, 120); }
    return { ok: false, status: res.status, reason };
  } catch (err) {
    return { ok: false, status: 0, reason: 'network' };
  } finally {
    clearTimeout(timer);
  }
}

function placeholderAlert(kind, desktopName) {
  const host = desktopName ? `「${desktopName}」` : '你的电脑';
  return kind === 'attention'
    ? { title: '有请求等待你的决定', body: `${host}有内容需要你在手机上查看。` }
    : { title: '任务已完成', body: `${host}的一项任务已完成。` };
}

function collapseId(payload) {
  return `dsh-${payload.taskId}-${payload.kind}`;
}

async function rateLimit(env, installId, max, windowMs) {
  const key = `rl:${installId}`;
  const now = Date.now();
  const record = JSON.parse((await env.DEVICES.get(key)) ?? '[]');
  const recent = record.filter((t) => now - t < windowMs);
  if (recent.length >= max) {
    return { allowed: false, retryAfterMs: windowMs - (now - recent[0]) };
  }
  recent.push(now);
  await env.DEVICES.put(key, JSON.stringify(recent), { expirationTtl: 120 });
  return { allowed: true };
}

async function readJson(request) {
  try { return await request.json(); } catch { return null; }
}

function pemToDer(pem) {
  const b64 = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
