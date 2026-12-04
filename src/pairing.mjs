// pairing.mjs — 配对与设备凭证（GW-4 / GW-7）
// 安全约束（不可放松）：
//   · 配对码 6 位数字、TTL 120s、单次有效、生成 5 次/分钟；
//   · 错 5 次锁定 60s，且锁定期间不泄露"码对不对"；
//   · 凭证只存哈希，内存里不保留明文副本；
//   · 撤销是"整设备"语义，客户端收到 4009 必须清本地凭证并停止重连。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fail } from './protocol.mjs';

const CODE_TTL_SEC = 120;
const CODE_MAX_ATTEMPTS = 5;
const CODE_RATE_LIMIT = 5;
const CODE_RATE_WINDOW_MS = 60_000;
const LOCK_MS = 60_000;
const TOKEN_TTL_SEC = 30 * 24 * 3600;
// 活跃设备上限的**兜底值**（无权益结论时用）。真正的上限由权益给出：
// free 2 台 / pro 5 台（2026-12-02 用户裁定），构造时注入 getter。
//
// 2026-12-02 起满员**不再静默挤掉最旧那台**：用户在旧机上啥也没干就被踢，
// 只会以为「怎么突然连不上了」。改为抛 5180，面板给出「解绑一台再继续」的
// 可操作提示——换设备时先解绑是明确动作，不是后台发生的意外。
const DEFAULT_MAX_ACTIVE_DEVICES = 2;

const SCOPES = ['tasks.read', 'tasks.write', 'todos.answer', 'artifacts.read'];
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

// 持久化（借鉴 dsh-plugin-mobile-gateway 的 gateway-state 原子写模式）：
//   · tmp 文件 + rename，写一半进程死掉不会留下半截 JSON；
//   · 目录 0700 / 文件 0600，只存 token 哈希，不存明文；
//   · 有意偏离第三方的「损坏即 fail-fast」：我们的插件跑在宿主进程内（R12），
//     状态文件损坏不该带崩宿主——改成备份损坏文件后空表启动。
function loadDevices(file, log) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.devices)) throw new Error('结构不符');
    const now = Date.now();
    // 过期设备加载时即丢弃（撤销的保留：audit 语义 + 4009 响应需要知道它存在过）
    return parsed.devices.filter((d) => d && typeof d.deviceTokenHash === 'string'
      && (!d.expiresAt || Date.parse(d.expiresAt) > now));
  } catch (err) {
    const backup = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    try {
      fs.renameSync(file, backup);
      log(`pair  设备注册表损坏，已备份到 ${path.basename(backup)} 并空表启动（${err.message}）`);
    } catch {
      log(`pair  设备注册表损坏且备份失败，空表启动（${err.message}）`);
    }
    return [];
  }
}

function saveDevices(file, devices) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const payload = JSON.stringify({ version: 1, savedAt: new Date().toISOString(), devices }, null, 2);
  try {
    fs.writeFileSync(tmp, payload, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch { /* 刚写的文件权限已正确 */ }
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* rename 成功时 tmp 已不存在 */ }
  }
}

export class PairingService {
  constructor({ now = () => Date.now(), log = () => {}, file = null, maxDevices = null } = {}) {
    this.now = now;
    this.log = log;
    // 数字或函数都可以：server 注入函数是为了权益变化（订阅/到期）后立刻生效，
    // 不用重建 PairingService、也不用重启网关。
    this.maxDevicesSource = maxDevices;
    this.file = file; // 提供则设备注册表落盘；不提供保持纯内存（测试/临时实例）
    this.code = null; // { value, expiresAt, attempts, deviceName }
    this.lockedUntil = 0;
    this.issued = []; // 时间戳数组，用于限速
    this.devices = new Map(); // tokenHash -> device
    this.byDeviceId = new Map();
    if (this.file) this.#load();
  }

  #load() {
    try {
      let deduped = 0;
      for (const device of loadDevices(this.file, this.log)) {
        // 同一 installId 只认最新一条：历史上重配对会堆积重复记录（同机 6 条），
        // 旧的直接标记撤销——audit 语义保留，verify() 对它们回 4009。
        const existing = [...this.devices.values()].find((d) => !d.revoked && d.installId === device.installId);
        if (existing && String(existing.createdAt) > String(device.createdAt)) {
          device.revoked = true;
          deduped += 1;
        } else if (existing) {
          existing.revoked = true;
          deduped += 1;
        }
        this.devices.set(device.deviceTokenHash, device);
        this.byDeviceId.set(device.deviceId, device);
      }
      // 历史积压一并压回上限：活跃设备只保留最新 N 台（N 取当前权益上限），
      // 更旧的标记撤销（手机下次请求收到 4009，重新扫码即可，不丢 audit 记录）。
      // 读盘阶段是唯一允许「按上限回收」的地方——升级前的老数据可能超出新上限，
      // 不回收就会让用户卡在 5180 且无法自助恢复。
      const overflow = [...this.devices.values()].filter((d) => !d.revoked)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
        .slice(this.maxDevices);
      for (const device of overflow) device.revoked = true;
      if (overflow.length) deduped += overflow.length;
      const n = this.devices.size;
      if (n) this.log(`pair  从注册表恢复 ${n} 台设备（活跃 ${[...this.devices.values()].filter((d) => !d.revoked).length}）${deduped ? `，按上限/去重回收 ${deduped} 条旧记录` : ''}`);
      if (deduped) this.#persist();
    } catch (err) {
      // 读盘失败（权限等）不阻塞启动：R12——网关以降级形态活着，手机最多重新配对
      this.log(`pair  设备注册表读取失败，本次以内存态运行：${err.message}`);
    }
  }

  #persist() {
    if (!this.file) return;
    try {
      saveDevices(this.file, [...this.devices.values()]);
    } catch (err) {
      this.log(`pair  设备注册表写入失败（内存态不受影响）：${err.message}`);
    }
  }

  #prune() {
    const cutoff = this.now() - CODE_RATE_WINDOW_MS;
    this.issued = this.issued.filter((t) => t > cutoff);
  }

  issueCode({ deviceName = 'iOS 设备' } = {}) {
    this.#prune();
    if (this.issued.length >= CODE_RATE_LIMIT) {
      const retryAfterMs = Math.max(1000, this.issued[0] + CODE_RATE_WINDOW_MS - this.now());
      throw fail(4029, undefined, { retryAfterMs });
    }
    const value = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    const expiresAt = this.now() + CODE_TTL_SEC * 1000;
    this.code = { value, expiresAt, attempts: CODE_MAX_ATTEMPTS, deviceName };
    this.issued.push(this.now());
    this.log(`pair  code=${value} ttl=${CODE_TTL_SEC}s`);
    return {
      code: value,
      expiresAt: new Date(expiresAt).toISOString(),
      expiresInSec: CODE_TTL_SEC,
      attemptsRemaining: CODE_MAX_ATTEMPTS,
    };
  }

  redeem({ code, deviceName, installId, platform = 'ios', appVersion = '' }) {
    if (!code || !/^\d{6}$/.test(String(code))) throw fail(4400, '配对码应为 6 位数字');
    if (!installId) throw fail(4400, '缺少 installId');

    if (this.lockedUntil > this.now()) {
      throw fail(4008, undefined, { retryAfterMs: this.lockedUntil - this.now() });
    }
    if (!this.code || this.code.expiresAt <= this.now()) {
      throw fail(4008, '配对码已过期，请重新生成');
    }
    if (code !== this.code.value) {
      this.code.attempts -= 1;
      if (this.code.attempts <= 0) {
        this.code = null;
        this.lockedUntil = this.now() + LOCK_MS;
        this.log('pair  连错 5 次，锁定 60s');
      }
      throw fail(4008, undefined, { attemptsRemaining: Math.max(0, this.code?.attempts ?? 0) });
    }

    // 单次有效：兑换即作废，不留复用窗口
    const matchedDeviceName = this.code.deviceName;
    this.code = null;

    // 同一 installId 重新配对 = 换凭证，不是新增设备：覆盖旧记录。
    // 旧行为是无脑新增，同一台手机重装一次 App 就多一条（曾堆到 60 条）。
    for (const [hash, d] of [...this.devices]) {
      if (d.installId === installId && !d.revoked) {
        this.devices.delete(hash);
        this.byDeviceId.delete(d.deviceId);
      }
    }

    // 活跃设备上限：满员时**拒绝**并回 5180（不再挤掉最旧那台）。
    // 同一 installId 重新配对在上一步已覆盖旧记录，所以这里只会拦住「真·新增设备」。
    const limit = this.maxDevices;
    const active = [...this.devices.values()].filter((d) => !d.revoked)
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    if (active.length >= limit) {
      this.log(`pair  手机连接数已达上限 ${limit}（已绑 ${active.length}），拒绝新增设备`);
      throw fail(5180, undefined, { limit, activeDevices: active.length });
    }

    const token = `dt_${crypto.randomBytes(18).toString('hex')}`;
    const device = {
      deviceId: `dev_${crypto.randomBytes(4).toString('hex')}`,
      deviceTokenHash: sha256(token),
      installId,
      deviceName: deviceName || matchedDeviceName,
      platform,
      appVersion,
      scopes: [...SCOPES],
      createdAt: new Date(this.now()).toISOString(),
      expiresAt: new Date(this.now() + TOKEN_TTL_SEC * 1000).toISOString(),
      // 最近一次「设备带着凭证出现过」的时间（WS hello / 心跳时刷新）。
      // 面板据此给离线设备显示「多久没来了」。旧状态文件无此字段 → 读为 null，
      // 不因缺字段破坏加载/去重路径（容忍 null 是硬约束）。
      lastSeenAt: new Date(this.now()).toISOString(),
      revoked: false,
    };
    this.devices.set(device.deviceTokenHash, device);
    this.byDeviceId.set(device.deviceId, device);
    this.#persist();
    this.log(`pair  兑换成功 device=${device.deviceId}`);
    return {
      deviceId: device.deviceId,
      deviceToken: token,
      tokenType: 'Bearer',
      expiresAt: device.expiresAt,
      scopes: device.scopes,
      pairedAt: device.createdAt,
    };
  }

  /** 校验 Bearer；失败抛 4001 / 4009（已撤销），均由客户端做不同处理 */
  verify(token) {
    if (!token) throw fail(4001);
    const device = this.devices.get(sha256(token));
    if (!device) throw fail(4001);
    if (device.revoked) throw fail(4009);
    if (Date.parse(device.expiresAt) <= this.now()) throw fail(4001);
    return device;
  }

  revokeAll() {
    let n = 0;
    for (const d of this.devices.values()) {
      if (!d.revoked) {
        d.revoked = true;
        n += 1;
      }
    }
    if (n) {
      this.#persist();
      this.log(`pair  撤销全部设备 n=${n}`);
    }
    return n;
  }

  /**
   * 桌面面板的设备清单：只回显展示字段，绝不泄露 deviceTokenHash / installId。
   * 撤销过的设备不入列——面板问的是「现在还能连上来的设备」，
   * 历史审计记录留在注册表里供 verify() 回 4009，但不给用户看。
   */
  listDevices() {
    return [...this.devices.values()]
      .filter((d) => !d.revoked && (!d.expiresAt || Date.parse(d.expiresAt) > this.now()))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map((d) => ({
        deviceId: d.deviceId,
        deviceName: d.deviceName || '未命名设备',
        platform: d.platform,
        appVersion: d.appVersion,
        createdAt: d.createdAt,
        expiresAt: d.expiresAt,
        // 旧状态文件无该字段 → null（面板显示「—」或「时间未知」，不抛错）。
        lastSeenAt: d.lastSeenAt ?? null,
      }));
  }

  /**
   * 已认证设备在 WS hello 时回报「关于 → 设备名称」全称，立即覆盖配对时记下的名字。
   * 名字来自设备自身，服务端不截短、不改写；空值忽略，撤销设备不接受改名。
   */
  renameDevice(deviceId, name) {
    if (typeof name !== 'string') return false;
    const clean = name.trim();
    if (!clean) return false;
    const device = this.byDeviceId.get(String(deviceId || ''));
    if (!device || device.revoked || device.deviceName === clean) return false;
    device.deviceName = clean;
    this.#persist();
    this.log(`pair  更新设备名 device=${device.deviceId} name=${clean}`);
    return true;
  }

  /**
   * WS hello / 心跳时刷新「最近出现时间」，供面板给离线设备显示相对时间。
   * 落盘节流（默认 60s）：心跳可能每几秒一次，频繁原子写会白白消耗磁盘；
   * 内存值每次都更新，面板读的是内存，所以显示不受节流影响；进程重启后
   * 设备重连会再次 touch，最新值自然会补上。
   */
  touchDevice(deviceId) {
    const device = this.byDeviceId.get(String(deviceId || ''));
    if (!device || device.revoked) return false;
    const now = this.now();
    const prev = device.lastSeenAt ? Date.parse(device.lastSeenAt) : 0;
    // 少于 5s 的重复 touch 忽略（同一次连接 hello + 紧接心跳），避免抖动。
    if (prev && now - prev < 5000) return true;
    device.lastSeenAt = new Date(now).toISOString();
    if (!this._lastSeenPersistAt || now - this._lastSeenPersistAt >= 60_000) {
      this._lastSeenPersistAt = now;
      this.#persist();
    }
    return true;
  }

  /** 单设备下线：设备下次带旧凭证请求会收到 4009 并清本地凭证。 */
  revokeDevice(deviceId) {
    const device = this.byDeviceId.get(String(deviceId || ''));
    if (!device || device.revoked) return 0;
    device.revoked = true;
    this.#persist();
    this.log(`pair  下线设备 device=${device.deviceId} name=${device.deviceName || '-'}`);
    return 1;
  }

  /** 当前生效的手机连接上限。权益/订阅变化后无需重建实例，下一次读就是新值。 */
  get maxDevices() {
    try {
      const raw = typeof this.maxDevicesSource === 'function'
        ? this.maxDevicesSource()
        : this.maxDevicesSource;
      const n = Number(raw);
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_MAX_ACTIVE_DEVICES;
    } catch {
      return DEFAULT_MAX_ACTIVE_DEVICES;
    }
  }

  stats() {
    return {
      devices: this.devices.size,
      activeDevices: [...this.devices.values()].filter((d) => !d.revoked).length,
      codeActive: Boolean(this.code && this.code.expiresAt > this.now()),
      lockedUntil: this.lockedUntil > this.now() ? new Date(this.lockedUntil).toISOString() : null,
    };
  }
}
