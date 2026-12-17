// server.mjs — 组装：http server + REST + WS
// 监听面：默认绑 0.0.0.0（局域网伴侣是产品的核心路径；管理面仍回环-only，见 rest.mjs）。
// 端口被占用时自动顺延（R12：插件跑在宿主进程内，不能因为端口冲突就挂掉宿主）

import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { GatewayCore } from './gateway.mjs';
import { PairingService } from './pairing.mjs';
import { TicketStore, attachWebSocket } from './ws.mjs';
import { createRestRouter } from './rest.mjs';
import { createEntitlement } from './entitlement.mjs';
import { TunnelManager } from './tunnel.mjs';
import { createPushService, notificationForFrame } from './push.mjs';
import { startInstall, installStatus } from './cloudflared-install-job.mjs';

const PORT_FALLBACK = 8;

const PRIVATE_IPV4 = [/^10\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./];

function isPrivateIPv4(addr) {
  return PRIVATE_IPV4.some((re) => re.test(addr));
}

// 虚拟网卡：Windows 上 Hyper-V / WSL / VMware 会各造一块 172.x 的网卡，
// macOS 上 utun* 是 VPN。如果按「第一个私网地址」取，手机拿到的往往是这些
// 根本不通的地址 —— 扫码后一直转圈，用户只会以为插件坏了。
const VIRTUAL_IF = /(vEthernet|VMware|VirtualBox|Hyper-?V|Loopback|WSL|Docker|Tailscale|ZeroTier|TAP-|tap\d|utun|tun\d|ppp\d)/i;
// 物理网卡常见命名（Windows 中文系统是「以太网 / WLAN / Wi-Fi」，macOS 是 en0/en1）
const PHYSICAL_IF = /^(en\d|eth\d|wlan\d|wi-?fi|ethernet|以太网|wlan|无线)/i;

/**
 * 手机要填的「电脑地址」。
 *
 * 优先级：物理网卡 > 其它非虚拟网卡；同类里 192.168 > 10 > 172.16-31
 * （家用路由器几乎都在 192.168，而 172.16/12 更容易是虚拟网段）。
 * 实在挑不出来再退回「第一个私网 IPv4」，保证老行为不至于更差。
 */
export function lanIPv4(ifaces = os.networkInterfaces()) {
  const candidates = [];
  for (const [name, list] of Object.entries(ifaces)) {
    for (const i of list || []) {
      if (i.family !== 'IPv4' || i.internal || !isPrivateIPv4(i.address)) continue;
      let score = 0;
      if (!VIRTUAL_IF.test(name)) score += 10;
      if (PHYSICAL_IF.test(name)) score += 5;
      if (i.address.startsWith('192.168.')) score += 3;
      else if (i.address.startsWith('10.')) score += 2;
      else score += 1;
      candidates.push({ address: i.address, score, name });
    }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0].address;
}

export function makeHostAllow(suffixes = []) {
  const list = suffixes.map((s) => s.toLowerCase().replace(/^\*?\./, ''));
  return (hostHeader) => {
    if (!hostHeader) return false;
    const host = String(hostHeader).split(':')[0].toLowerCase();
    if (host === '127.0.0.1' || host === 'localhost' || host === '::1') return true;
    // 手机经局域网 IP 直连：Host 头是私网地址（例 192.168.1.5:3081），必须放行，
    // 否则 REST 通了 WS 握手也会被拒（半通比不通更难诊断）。
    if (isPrivateIPv4(host)) return true;
    if (/^(fc|fd)[0-9a-f]{2}:/.test(host) || host.startsWith('fe80:')) return true; // IPv6 ULA/链路本地
    return list.some((s) => host === s || host.endsWith(`.${s}`));
  };
}

export async function createGateway({
  host,
  port = 3081,
  hostSuffixes = [],
  dev = false,
  log = () => {},
  addrs = {},
  allowLan = true,
  tunnelExecutable = 'auto',
  // 设备注册表落盘路径（可选）。提供后配对设备跨重启保留，手机无需重新配对。
  pairingFile = null,
  tunnelAutoRestart = false,
  // cloudflared 缺依赖时是否后台静默下载（B+ 方案，0.6.0）。默认关闭，由插件入口显式开启，
  // 避免测试/开发创建网关时意外联网；生产默认 true，可用 tunnel.autoDownload=false 关闭。
  tunnelAutoDownload = false,
  // 启动后延迟多久预热（毫秒）：给宿主启动让路，也避免一开机就抢带宽。
  tunnelPrewarmDelayMs = 2500,
  // 安装任务透传参数（测试注入 fetchImpl / destDir / sources 等；生产为空）。
  tunnelInstallOptions = {},
  // Pro 固定地址开通器（见 cloudflare.mjs）。**提供即切到 named 模式**：
  // 有稳定子域就不该再退化成随机域名。为 null 时保持 Quick Tunnel 行为不变。
  // rebuildProvisioner：运行时重建工厂（入口注入，内部重跑 resolveProvisioner）。
  // 为什么必须有：开通器在启动时一次性判定，而 cert.pem 是**之后**经浏览器授权
  // 才出现的——「全新机器 → 登录授权 → 分配固定地址」这条链必须能在运行时重判，
  // 否则装好 cloudflared、授权完成也永远只能 Quick Tunnel（真机实测踩坑）。
  tunnelProvisioner = null,
  rebuildProvisioner = null,
  tunnelPidFile = null,
  // 隧道子进程的 spawn 实现。默认用 node:child_process；测试注入假进程，
  // 嵌入式场景也可替换（TunnelManager 本身已支持，这里只是让网关能透传）。
  tunnelSpawn = null,
  // 面板「重新授权」用的 cloudflared 与会话（测试注入；生产走发现链 + 真子进程）
  loginExecutable = null,
  loginManager = null,
  // 系统剪贴板写入实现（测试注入；生产用 pbcopy/clip 真跑）
  clipboardImpl = null,
  // 订阅权益落盘路径（null = 纯内存；插件入口传 ~/.dsh/mobile-access/entitlement.json）。
  // 测试绝不能默认写用户 home：gateway 默认内存态，只有生产入口才给文件。
  entitlementFile = null,
  // 权益内核注入（测试造真证书链时用；生产不传，走默认实现）
  entitlement = null,
  // 远程门：'off' 不拦（默认，免得旧客户端突然连不上）；'enforce' 远程必须有 Pro。
  remoteGate = 'off',
  // 开发机白名单（deviceId / installId）：命中时本机按永久版放行远程，
  // 不落盘、不记账、不影响其它设备。空数组 = 功能未启用。
  devDevices = [],
  // 宽限期上限（天）。App Store Connect 侧设 16 天，这里必须 ≥ 它，否则会提前断供。
  graceDays = 16,
  // 推送中继（Phase B）：endpoint 为 null = 未配置，面板隐藏「手机通知」整块。
  // 状态文件只存 capabilityToken/previewKey，不存 apnsToken（见 push.mjs 顶部）。
  pushFile = null,
  pushEndpoint = null,
  pushRelayToken = null,
  // 推送服务注入（测试用；生产不传，走 createPushService 默认实现）
  pushService = null,
} = {}) {
  if (!host) throw new Error('createGateway 需要 host 适配器');

  // 网关自身提供的能力（与宿主能力合并后对外声明）：
  // 只加"客户端需要据此决定走哪条路"的项，不虚报业务能力。
  const GATEWAY_CAPS = ['ws.ticket', 'entitlement'];
  // info() 绝不抛：宿主未就绪时给"降级但可诊断"的答案，
  // 否则网关会连启动都失败，用户在手机上只会看到"连不上"而不知道原因。
  const hostView = Object.create(host, {
    info: {
      value: () => {
        try {
          const i = host.info();
          return { ...i, caps: [...new Set([...(i.caps || []), ...GATEWAY_CAPS])] };
        } catch (err) {
          return {
            hostId: 'host_unknown',
            hostName: '主机端未就绪',
            hostVersion: 'unknown',
            platform: process.platform,
            protocolVersion: '1.0',
            caps: [...GATEWAY_CAPS],
            degraded: true,
            reason: err.message,
          };
        }
      },
    },
    kind: { value: host.kind },
  });

  // 手机连接上限由权益给出（统一 5 台，2026-12-17 裁定）。用 getter 而不是启动时取值：
  // 订阅在运行中变化（购买/到期）后立刻生效，不需要重启网关或重建配对服务。
  // 权益内核在下面才构造，所以这里先留引用。
  let entitlementRef = null;
  const pairing = new PairingService({
    log,
    file: pairingFile,
    maxDevices: () => entitlementRef?.snapshot?.()?.limits?.maxPhones,
  });
  const tickets = new TicketStore();
  // 推送服务在权益之后才构造（要用 hostName），这里先留引用给 onPublish 闭包。
  let pushRef = null;
  const core = new GatewayCore({
    host: hostView,
    pairing,
    log,
    onPublish: (frame) => {
      const job = notificationForFrame(frame);
      if (!job || !pushRef) return;
      // 尽力而为：失败只记日志，绝不让推送把事件扇出拖住。
      Promise.resolve(pushRef.notify(job)).catch((err) => log(`push  notify 异常（已忽略）：${err.message}`));
    },
  });

  // 隧道（GW-8）：地址漂移必须广播，否则客户端会一直连旧域名。
  const tunnel = new TunnelManager({
    port,
    log,
    executable: tunnelExecutable,
    ...(tunnelSpawn ? { spawnImpl: tunnelSpawn } : {}),
    // 插件形态默认开自动重拉：宿主进程长活，cloudflared 意外退出后
    // 不重拉的话手机会一直显示「在线」但隧道实际已死。
    autoRestart: tunnelAutoRestart,
    mode: tunnelProvisioner ? 'named' : 'quick',
    // 孤儿回收用：宿主被 kill -9 时 cloudflared 不随父进程退出
    pidFile: tunnelPidFile || path.join(os.homedir(), '.dsh', 'mobile-access', 'cloudflared.pid'),
    // named 的 token 每次启动时现取（可能顺带完成开通），**不进 argv**。
    // 这里读 tunnel.port 而不是外层 port：端口被占用时会顺延，ingress 必须跟着走。
    resolveNamedTarget: tunnelProvisioner
      ? () => tunnelProvisioner.credential({ port: tunnel.port })
      : null,
    onAddrChanged: (url, prevUrl) => {
      core.notifyGateway({ event: 'addr_changed', baseUrl: url, prevBaseUrl: prevUrl });
    },
  });

  // 开通器是可变的：登录授权拿到 cert.pem 后由 rebuildTunnelProvisioner 重判。
  // config.tunnelProvisioner 用 getter——rest 层每次读取都拿最新值，不存在旧引用。
  let provisioner = tunnelProvisioner;
  const applyProvisioner = (next) => {
    provisioner = next || null;
    config.tunnel.mode = provisioner ? 'named' : 'quick';
    config.tunnel.resolveNamedTarget = provisioner
      ? () => provisioner.credential({ port: config.tunnel.port })
      : null;
    activeSuffixes = provisioner?.baseDomain ? [...baseSuffixes, provisioner.baseDomain] : [...baseSuffixes];
    hostAllow = makeHostAllow(activeSuffixes);
    log(`tunnel 开通器重判 → ${provisioner ? provisioner.kind : 'quick（无固定地址凭据）'}`);
    return { provisionerKind: provisioner?.kind ?? null, mode: config.tunnel.mode };
  };

  // 权益内核：Apple 交易是唯一事实源，网关自己记账（见 entitlement.mjs 顶部）。
  // 注入优先（测试造真证书链）；默认实现只看选项，不偷偷读用户 home。
  const entitlementStore = entitlement || createEntitlement({ file: entitlementFile, graceDays, log, devDevices });
  entitlementRef = entitlementStore; // 供上面的 maxDevices getter 读取

  // 推送中继客户端：endpoint 未配置时 configured=false，面板隐藏通知分区。
  // 注册/上报都是旁路，任何失败只影响推送本身。
  pushRef = pushService || createPushService({
    file: pushFile,
    endpoint: pushEndpoint,
    relayToken: pushRelayToken,
    log,
    desktopName: () => {
      try { return hostView.info().hostName || ''; } catch { return ''; }
    },
  });

  const config = {
    dev,
    addrs,
    adapterKind: host.kind,
    // 权益内核是网关唯一可信的订阅判定源；remoteGate 决定此刻要不要拦远程
    entitlement: entitlementStore,
    push: pushRef,
    remoteGate,
    graceDays,
    wsStats: () => ws.stats(),
    dropAll: () => ws.dropAll?.() ?? 0,
    tunnel,
    tunnelAutoDownload: Boolean(tunnelAutoDownload),
    tunnelInstallOptions: tunnelInstallOptions || {},
    get tunnelProvisioner() { return provisioner; },
    hostView,
    ...(loginExecutable ? { loginExecutable } : {}),
    ...(loginManager ? { loginManager } : {}),
    ...(clipboardImpl ? { clipboardImpl } : {}),
    // 手机端要填的「电脑地址」（LAN IP:port）；未起或无私网地址时为 null
    lanAddr: () => (listening?.lan ?? null),
    /** 运行时重判开通器。隧道在跑时先停（旧 ingress 不能挂着），失败则回滚不重建。 */
    rebuildTunnelProvisioner: async () => {
      if (typeof rebuildProvisioner !== 'function') return null;
      const wasRunning = tunnel.state === 'running' || tunnel.state === 'starting';
      if (wasRunning) {
        try { await tunnel.stop(); } catch (err) {
          log(`tunnel 重建前停止失败（继续重判）${err?.message || err}`);
        }
      }
      return applyProvisioner(rebuildProvisioner());
    },
  };
  const handler = createRestRouter({ core, pairing, host: hostView, tickets, config, log });
  // 固定地址是自有域名：隧道进来的 Host 是 dsh-xxxx.matrixboard.cn，
  // 不把 zone 加进白名单会在 WS 握手阶段 403（REST 通但实时不通，最难查的一种半通）。
  const baseSuffixes = hostSuffixes?.length ? hostSuffixes : ['trycloudflare.com'];
  let activeSuffixes = tunnelProvisioner?.baseDomain ? [...baseSuffixes, tunnelProvisioner.baseDomain] : [...baseSuffixes];
  let hostAllow = makeHostAllow(activeSuffixes);

  const server = http.createServer((req, res) => {
    handler(req, res).catch((err) => {
      log(`http  unhandled ${err.stack || err}`);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 4500, message: '网关内部错误' } }));
      } else res.end();
    });
  });
  server.keepAliveTimeout = 15_000;

  // 远程门在 WS 侧的同一条判定：REST 拦住了、WS 却放行，等于把绕过路径留在原地
  // （WS 帧里能发指令）。判据与 rest.mjs 完全一致：只看边缘头，不看客户端自述。
  //
  // 设备身份也要在门禁阶段拿得到：开发机白名单是按设备认的。票据用 `peek`
  // 只读不消费——被拦下的连接不该顺手把用户的一次性票据烧掉。
  const resolveUpgradeDevice = (req) => {
    try {
      const protos = String(req.headers['sec-websocket-protocol'] || '')
        .split(',').map((s) => s.trim()).filter(Boolean);
      const ticketItem = protos.find((p) => p.startsWith('ticket.'));
      const headerAuth = String(req.headers.authorization || '');
      const raw = ticketItem
        ? ticketItem.slice('ticket.'.length)
        : (/^ticket\s+/i.test(headerAuth) ? headerAuth.replace(/^ticket\s+/i, '') : null);
      if (raw !== null) {
        const rec = tickets.peek(raw);
        return rec ? (pairing.byDeviceId.get(rec.deviceId) || null) : null;
      }
      if (headerAuth) return pairing.verify(headerAuth.replace(/^Bearer\s+/i, ''));
    } catch { /* 认不出设备 = 没有豁免，交给下面的快照判 */ }
    return null;
  };

  const gateRemoteUpgrade = (req) => {
    if (String(remoteGate || 'off') !== 'enforce') return null;
    const edge = ['cf-connecting-ip', 'cf-ray', 'cf-visitor', 'cf-ipcountry']
      .some((h) => req.headers[h] !== undefined);
    if (!edge) return null;
    return entitlementStore.snapshot(resolveUpgradeDevice(req)).remoteAllowed
      ? null
      : { status: 402, code: 4030, message: '远程连接需要 DSH Pro' };
  };

  const ws = attachWebSocket(server, { core, pairing, tickets, log, hostAllow, gateRemote: gateRemoteUpgrade, push: pushRef });

  let listening = null;
  let prewarmTimer = null;

  /**
   * cloudflared 缺依赖时的启动预热（B+ 静默下载）：
   * 插件启动后延迟片刻自动后台下载，用户点「开启远程」时通常已就绪。
   * 只在 autoDownload 开启且组件确实缺失时触发；失败静默（面板点击时会重试并回退安装指引）。
   */
  const scheduleCloudflaredPrewarm = () => {
    if (!config.tunnelAutoDownload || prewarmTimer) return;
    if (tunnel.status().executable !== 'missing') return;
    prewarmTimer = setTimeout(() => {
      prewarmTimer = null;
      try {
        if (tunnel.status().executable !== 'missing') return;
        const st = installStatus().state;
        if (st === 'downloading' || st === 'verifying') return;
        log('tunnel cloudflared 缺失 → 后台静默准备组件');
        startInstall({
          ...(config.tunnelInstallOptions || {}),
          onSuccess: (installed) => {
            try { config.tunnelProvisioner?.useExecutable?.(installed.executable); } catch { /* 回填失败不影响安装 */ }
            log(`tunnel cloudflared 就绪 source=${installed.source || (installed.reused ? 'reused' : 'unknown')}`);
          },
        });
      } catch (err) {
        log(`tunnel cloudflared 预热跳过 ${err?.code || ''} ${err?.message || err}`);
      }
    }, tunnelPrewarmDelayMs);
    prewarmTimer.unref?.();
  };

  const tryListen = (candidate) =>
    new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve(candidate);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(candidate, allowLan ? '0.0.0.0' : '127.0.0.1');
    });

  async function start() {
    core.start();
    let lastErr = null;
    for (let i = 0; i < PORT_FALLBACK; i += 1) {
      try {
        const used = await tryListen(port + i);
        const addr = server.address();
        const lan = lanIPv4();
        listening = {
          port: used,
          address: addr.address,
          requested: port,
          fallback: used !== port,
          lan: allowLan && lan ? `${lan}:${used}` : null,
        };
        // 隧道指向真实监听端口（端口可能因占用而顺延）
        tunnel.port = used;
        log(`srv   listening ${addr.address}:${used}${used !== port ? ` (端口 ${port} 被占用，已顺延)` : ''}`);
        if (listening.lan) log(`srv   LAN    http://${listening.lan}/mobile/v1/health（手机端填这个地址）`);
        scheduleCloudflaredPrewarm();
        return listening;
      } catch (err) {
        lastErr = err;
        if (err.code !== 'EADDRINUSE' && err.code !== 'EACCES') break;
      }
    }
    core.stop();
    throw lastErr || new Error('无法绑定端口');
  }

  async function stop() {
    if (prewarmTimer) { clearTimeout(prewarmTimer); prewarmTimer = null; }
    ws.closeAll();
    core.stop();
    // 先收隧道子进程，再关监听：反序会让 cloudflared 变成连不上任何东西的孤儿进程。
    await tunnel.stop().catch((err) => log(`tunnel stop error: ${err.message}`));
    await new Promise((resolve) => server.close(() => resolve()));
    await host.close?.();
    listening = null;
    log('srv   stopped');
  }

  return {
    server,
    core,
    pairing,
    tickets,
    tunnel,
    start,
    stop,
    get address() {
      return listening;
    },
    stats: () => ({ ...core.stats(), ws: ws.stats(), address: listening }),
  };
}
