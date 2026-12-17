// entitlement.mjs — 订阅权益内核：Apple 交易验签 → 状态归约 → 本机落盘
//
// 为什么放在网关而不是 App（商业报告 §8.1 第 2 条）：
//   客户端可被改，服务端才是唯一可信的判定点。手机把 Apple 签名的交易（JWS）
//   交给网关，网关离线验签后自己记账；之后每一次远程请求都按网关手里的结论放行。
//
// 为什么不用 @apple/app-store-server-library：
//   本插件是自托管、零 npm 依赖的形态（package.json 里没有 dependencies）。
//   官方库会把依赖树塞进用户的 ~/.dsh，且它面向"有服务器"的产品。
//   这里只用到它能力的核心：x5c 证书链验证 + ES256 签名验证 + 业务字段校验。
//   全部走 Node 内置 crypto（X509Certificate 自带 checkIssued/verify）。
//
// 安全底线：
//   · 链必须一路验到 Apple Root CA - G3，且根证书 SHA-256 指纹必须命中白名单；
//   · 生产构建只认 environment=Production，沙箱交易一律拒绝（否则测试购买就能白嫖）；
//   · bundleId 必须是本 App，防拿别家的合法 JWS 来冒充；
//   · 落盘只存结论，不存 JWS 全文（体积、隐私、以及"签名原文留在磁盘"都是不必要风险）。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fail } from './protocol.mjs';

export const STATE_VERSION = 1;

/**
 * Apple Root CA - G3 的 SHA-256（DER）。
 *
 * 取自 macOS 系统根证书库 /System/Library/Keychains/SystemRootCertificates.keychain，
 * 与 Apple 官方 https://www.apple.com/certificateauthority/ 公布的 AppleRootCA-G3.cer 同一张。
 * 换根等于换整个信任锚，因此这里写死；测试通过 rootPins 选项注入假根，不改本常量。
 */
export const APPLE_ROOT_CA_G3_SHA256 =
  '63343ABFB89A6A03EBB57E9B3F5FA7BE7C4F5C756F3017B3A8C488C3653E9179';

/** 默认产品目录。价格只在 App Store Connect 配，代码不写价格。 */
export const DEFAULT_PRODUCTS = Object.freeze({
  monthly: 'com.yelter.dshmobile.pro.monthly',
  yearly: 'com.yelter.dshmobile.pro.yearly',
  lifetime: 'com.yelter.dshmobile.pro.lifetime',
});

const STATE_FILE_NAME = 'entitlement.json';

function b64ToBuf(text) {
  const s = String(text || '');
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  return Buffer.from(s + pad, 'base64');
}

function isoOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const d = typeof value === 'number' ? new Date(value) : new Date(String(value));
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function ms(value) {
  if (value === null || value === undefined || value === '') return null;
  const d = typeof value === 'number' ? new Date(value) : new Date(String(value));
  return Number.isFinite(d.getTime()) ? d.getTime() : null;
}

/** JWS 拆三段。签名是 raw R||S（JWS 规范），不是 DER——验签时要显式指 dsaEncoding。 */
function decodeJws(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw fail(4031, '订阅凭据格式不正确，请重新同步');
  const [h, p, s] = parts;
  let header;
  let payload;
  try {
    header = JSON.parse(b64ToBuf(h).toString('utf8'));
    payload = JSON.parse(b64ToBuf(p).toString('utf8'));
  } catch {
    throw fail(4031, '订阅凭据内容无法解析，请重新同步');
  }
  return { header, payload, signingInput: Buffer.from(`${h}.${p}`, 'utf8'), signature: b64ToBuf(s) };
}

/**
 * 验证 x5c 证书链，返回叶证书。
 *
 * 顺序是 [leaf, intermediate, root]。逐级用父证书公钥验子证书签名，
 * 最后要求链尾就是白名单里的 Apple 根——只验签名不验根，等于谁都能自己签一条链。
 */
function verifyChain(x5c, { now, rootPins }) {
  if (!Array.isArray(x5c) || x5c.length < 2) throw fail(4031, '订阅凭据缺少证书链，请重新同步');
  const certs = x5c.map((b64) => {
    try {
      return new crypto.X509Certificate(b64ToBuf(b64));
    } catch {
      throw fail(4031, '订阅凭据证书无法解析，请重新同步');
    }
  });
  for (const cert of certs) {
    if (cert.validFromDate.getTime() > now || cert.validToDate.getTime() < now) {
      throw fail(4031, '订阅凭据证书不在有效期内，请重新同步');
    }
  }
  for (let i = 0; i < certs.length - 1; i += 1) {
    const child = certs[i];
    const parent = certs[i + 1];
    let ok = false;
    try {
      ok = child.checkIssued(parent) && child.verify(parent.publicKey);
    } catch {
      ok = false;
    }
    if (!ok) throw fail(4031, '订阅凭据证书链不成立，请重新同步');
  }
  const root = certs[certs.length - 1];
  const fingerprint = crypto.createHash('sha256').update(root.raw).digest('hex').toUpperCase();
  const pins = (rootPins || []).map((p) => String(p).toUpperCase());
  if (!pins.includes(fingerprint)) throw fail(4031, '订阅凭据不是 Apple 签发，已拒绝');
  return certs[0];
}

/**
 * 把一笔交易归约成权益结论。
 *
 * 试用 = offerType 1（推介优惠）。这不是我们自己猜的"7 天"：Apple 的试用期就在
 * 交易里，跟着 expiresDate 走，试用结束后同一笔交易会带着新的 expiresDate 续期。
 * 因此这里不需要任何倒计时逻辑，也不需要"试用是否用过"的本地标记。
 */
export function classifyTransaction(payload, {
  now = Date.now(),
  graceDays = 16,
  products = DEFAULT_PRODUCTS,
  renewalState = 'active',
} = {}) {
  const productId = String(payload?.productId || '');
  const isLifetime = productId === products.lifetime || payload?.type === 'Non-Consumable';
  if (isLifetime) {
    return { tier: 'pro', status: 'lifetime', productId, expiresAt: null, graceUntil: null };
  }
  const expires = ms(payload?.expiresDate);
  if (expires === null) {
    // 订阅却拿不到到期时间：宁可当没有，也不给无限期权限
    return { tier: 'free', status: 'none', productId, expiresAt: null, graceUntil: null };
  }
  const expiresAt = new Date(expires).toISOString();
  if (now < expires) {
    const trial = Number(payload?.offerType) === 1;
    return { tier: 'pro', status: trial ? 'trial' : 'active', productId, expiresAt, graceUntil: null };
  }
  // 过期之后：只有客户端明确声明"仍在宽限期"且未超出上限，才继续给 Pro。
  // 上限由网关自己的 graceDays 决定，客户端说多久都不作数。
  const graceUntilMs = expires + Math.max(0, graceDays) * 86_400_000;
  if (renewalState === 'grace' && now < graceUntilMs) {
    return {
      tier: 'pro',
      status: 'grace',
      productId,
      expiresAt,
      graceUntil: new Date(graceUntilMs).toISOString(),
    };
  }
  return { tier: 'free', status: 'expired', productId, expiresAt, graceUntil: null };
}

/** 新结论是否应当覆盖旧结论：只升不降，避免"重放一条旧 JWS 把有效权益冲掉"。 */
function shouldReplace(stored, next, now) {
  if (!stored) return true;
  if (stored.status === 'lifetime') return false;
  if (next.status === 'lifetime') return true;
  const storedUntil = ms(stored.expiresAt);
  const nextUntil = ms(next.expiresAt);
  if (storedUntil === null) return true;
  if (nextUntil === null) return false;
  // 旧结论已经过期：新结论无论如何都采纳（可能是退款、也可能是重新订阅）
  if (storedUntil <= now) return true;
  return nextUntil >= storedUntil;
}

function emptySnapshot() {
  return {
    tier: 'free',
    status: 'none',
    productId: null,
    expiresAt: null,
    graceUntil: null,
    environment: null,
    updatedAt: null,
    devBypass: false,
  };
}

/**
 * 开发机证据：`tier:'pro'` + `status:'lifetime'` + `devBypass:true`。
 *
 * 为什么复用 lifetime 而不是新造 status：iOS 侧把 status 当枚举解，
 * 遇到不认识的值会降级成「未订阅」——而 App 的更新永远比插件慢。
 * 用一个旧客户端也认识的终态，新客户端再额外认 `devBypass` 就能显示「开发者设备」。
 *
 * 这个快照**永不落盘**：它不是记账结论，只是「这台设备此刻算 Pro」的临时应答；
 * 白名单一撤就立刻失效，不会在 entitlement.json 里留下任何痕迹。
 */
function devSnapshot() {
  return {
    tier: 'pro',
    status: 'lifetime',
    productId: null,
    expiresAt: null,
    graceUntil: null,
    environment: 'Dev',
    updatedAt: null,
    remoteAllowed: true,
    devBypass: true,
    limits: { maxDesktops: 3, maxPhones: 5 },
  };
}

/**
 * @param {object} options
 * @param {string|null} options.file        状态文件路径；null = 纯内存（测试用）
 * @param {string} options.bundleId          必须是本 App 的 Bundle ID
 * @param {string[]} options.allowedEnvironments 生产只认 ['Production']
 * @param {number} options.graceDays         宽限期上限（ASC 侧设 16 天，这里必须 ≥ 它）
 * @param {string[]|Function} options.devDevices 开发机白名单（deviceId 或 installId，
 *        也接受返回数组的函数——用来支持「改文件后不重启也生效」）
 */
export function createEntitlement({
  file = null,
  bundleId = 'com.yelter.dshmobile',
  products = DEFAULT_PRODUCTS,
  graceDays = 16,
  allowedEnvironments = ['Production'],
  rootPins = [APPLE_ROOT_CA_G3_SHA256],
  clock = () => Date.now(),
  devDevices = [],
  log = () => {},
  // 设备配额：手机连接数统一 5 台（2026-12-17 用户裁定）。
  // 插件端面板不再区分免费/Pro，最多支持 5 台移动端同时连接；
  // 「一台手机能连几台电脑」由移动端按订阅自行设限，与这里的 maxPhones 无关。
  // maxPhones 是面板「已连/总数」的唯一来源；maxDesktops 为多桌面预留，
  // 当前不参与面板展示（插件只管手机连接数，保持原有语义）。
  limits: limitsOverride = null,
} = {}) {
  let state = null;
  const limitsFor = (tier) => limitsOverride ?? {
    maxDesktops: tier === 'pro' ? 3 : 1,
    maxPhones: 5,
  };

  /**
   * 白名单取值：数组或函数。任何异常都退回空表——
   * 豁免判定失败的方向必须是「不豁免」，绝不能因为读不到配置反而放开。
   */
  const devList = () => {
    let raw;
    try { raw = typeof devDevices === 'function' ? devDevices() : devDevices; } catch { return []; }
    if (!Array.isArray(raw)) return [];
    return raw.filter((id) => typeof id === 'string' && id.length > 0);
  };

  /** deviceId 或 installId 任一命中即算开发机（重配对换 deviceId、installId 不变）。 */
  const isDevDevice = (device) => {
    if (!device) return false;
    const list = devList();
    if (list.length === 0) return false;
    return list.includes(device.deviceId)
      || (typeof device.installId === 'string' && list.includes(device.installId));
  };

  const readState = () => {
    if (!file) return null;
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') log(`订阅状态不可用：${err.message}`);
      return null;
    }
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || parsed.version !== STATE_VERSION) throw new Error('结构不符');
      return parsed;
    } catch (err) {
      const backup = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      try {
        fs.renameSync(file, backup);
        log(`订阅状态损坏，已备份到 ${path.basename(backup)}（${err.message}）`);
      } catch {
        log(`订阅状态损坏且备份失败（${err.message}）`);
      }
      return null;
    }
  };

  const writeState = (next) => {
    state = next;
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (err) {
      // 落盘失败不能影响这次请求的判定结果：内存里已经是新结论了
      log(`订阅状态写入失败：${err.message}`);
    }
  };

  const ensureLoaded = () => {
    if (state === null) state = readState() || { version: STATE_VERSION, ...emptySnapshot() };
    return state;
  };

  /**
   * 对外快照：把"存了什么"翻译成"现在能干什么"。
   * 过期的结论在读取时就会被降级——不能靠"写的时候刚好没过期"来保证正确。
   *
   * @param {object|null} device 当前请求的设备（`{deviceId, installId}`）。
   *   给了就顺手判一次开发机白名单；不给 = 只看记账结论。
   *   白名单命中的应答不落盘、不进缓存，撤掉立即失效。
   */
  const snapshot = (device = null) => {
    if (isDevDevice(device)) return devSnapshot();
    const s = ensureLoaded();
    const now = clock();
    const base = {
      tier: s.tier || 'free',
      status: s.status || 'none',
      productId: s.productId ?? null,
      expiresAt: s.expiresAt ?? null,
      graceUntil: s.graceUntil ?? null,
      environment: s.environment ?? null,
      updatedAt: s.updatedAt ?? null,
      devBypass: false,
    };
    if (base.status === 'lifetime') return { ...base, tier: 'pro', remoteAllowed: true, limits: limitsFor('pro') };
    const until = ms(base.status === 'grace' ? base.graceUntil : base.expiresAt);
    if (base.tier !== 'pro' || until === null || until <= now) {
      return {
        ...base, tier: 'free', status: base.status === 'none' ? 'none' : 'expired',
        remoteAllowed: false, limits: limitsFor('free'),
      };
    }
    return { ...base, tier: 'pro', remoteAllowed: true, limits: limitsFor('pro') };
  };

  /** 收下一笔交易。验签不通过就抛 4031，绝不落盘。 */
  const ingest = (token, { renewalState = 'active' } = {}) => {
    const now = clock();
    const { header, payload, signingInput, signature } = decodeJws(token);
    if (header?.alg !== 'ES256') throw fail(4031, '订阅凭据签名算法不受支持，请重新同步');

    const leaf = verifyChain(header.x5c, { now, rootPins });
    let verified = false;
    try {
      verified = crypto.verify(
        'sha256',
        signingInput,
        { key: leaf.publicKey, dsaEncoding: 'ieee-p1363' },
        signature,
      );
    } catch {
      verified = false;
    }
    if (!verified) throw fail(4031, '订阅凭据签名校验失败，请重新同步');

    if (payload?.bundleId !== bundleId) {
      throw fail(4031, `订阅凭据属于其它 App（${payload?.bundleId || '未知'}），已拒绝`);
    }
    const env = String(payload?.environment || '');
    if (!allowedEnvironments.includes(env)) {
      throw fail(4031, `订阅凭据来自 ${env || '未知'} 环境，当前版本不接受`);
    }

    const next = classifyTransaction(payload, { now, graceDays, products, renewalState });
    const stored = ensureLoaded();
    if (!shouldReplace(stored, next, now)) {
      log('订阅：收到较旧的交易，保留现有结论');
      return snapshot();
    }
    const originalId = String(payload?.originalTransactionId || payload?.transactionId || '');
    writeState({
      version: STATE_VERSION,
      tier: next.tier,
      status: next.status,
      productId: next.productId || null,
      expiresAt: next.expiresAt,
      graceUntil: next.graceUntil,
      environment: env,
      // 只存哈希前缀：用于识别"这是不是同一笔订阅"，不需要原值
      originalIdHash: originalId ? crypto.createHash('sha256').update(originalId).digest('hex').slice(0, 16) : null,
      updatedAt: new Date(now).toISOString(),
    });
    return snapshot();
  };

  const clear = () => {
    writeState({ version: STATE_VERSION, ...emptySnapshot() });
    return snapshot();
  };

  return {
    snapshot,
    ingest,
    clear,
    /** 状态文件默认位置（沿用插件既有目录：~/.dsh/mobile-access/）。 */
    defaultFile: (home) => path.join(home, '.dsh', 'mobile-access', STATE_FILE_NAME),
  };
}
