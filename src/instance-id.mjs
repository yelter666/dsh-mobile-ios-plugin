// instance-id.mjs — 本机实例标识（`hostId`）的派生与落盘
//
// 背景（2026-12-04）：cordis 宿主上报的 `hostId` 一直是常量 `host_cordis`，
// 对每台电脑都一样。手机端此前拿它当「我的电脑」列表的主键，第二台电脑
// 扫码必然命中第一台的记录——真机表现是「加第二台只会把上一台改掉」。
// 网关这份 `dns-label.mjs` 里的注释早就写过同一结论（拿它派生子域会撞名）。
//
// 这里补上缺失的那一环：给每个安装一份**稳定且互不相同**的实例标识，
// 由它派生出 `host_<10 位十六进制>` 作为 `hostId` 下发。
//   · 稳定：落盘在 `~/.dsh/mobile-access/instance.json`，重启/升级都不变；
//   · 唯一：随机生成，不掺机器名（重名电脑也不会撞）；
//   · 短：10 位哈希，与隧道子域 `dsh-xxxxxxxxxx` 的长度口径一致。
//
// 为什么不直接复用隧道状态文件里的 `installationId`：那是**开通过固定地址**
// 才会有的一条记录，只走局域网的机器根本没有；拿它当身份会让「先局域网、
// 后开隧道」的机器换一次 id。身份必须与开通形态无关。

import crypto from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 与配对注册表、权益快照同目录：一台机器一份状态，卸载插件时一起清。 */
export const DEFAULT_INSTANCE_FILE = path.join(
  os.homedir(), '.dsh', 'mobile-access', 'instance.json'
);

/** 实例标识 → 下发的 `hostId`。纯函数，便于断言与排查「哪台机器是哪个 id」。 */
export function hostIdFor(instanceId) {
  if (!instanceId || typeof instanceId !== 'string') {
    throw new TypeError('hostIdFor 需要非空实例标识');
  }
  const digest = crypto.createHash('sha256').update(instanceId).digest('hex');
  return `host_${digest.slice(0, 10)}`;
}

/** 读已有实例标识；文件不存在、损坏、字段缺失都返回 null（下次重新生成）。 */
export function readInstanceId(file = DEFAULT_INSTANCE_FILE) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const id = typeof parsed?.instanceId === 'string' ? parsed.instanceId.trim() : '';
    return id || null;
  } catch {
    return null;
  }
}

/**
 * 取本机实例标识：env（联调/测试）→ 落盘 → 新生成并落盘。
 *
 * 落盘失败不阻断启动：本次照常下发一个 id，只是下次重启会变——
 * 「多一条重复记录」远好过「插件起不来」。日志里会留一行，便于事后归因。
 *
 * @param {object} [options]
 * @param {string} [options.file] 状态文件路径（默认 `~/.dsh/mobile-access/instance.json`）
 * @param {NodeJS.ProcessEnv} [options.env] 环境变量（默认 `process.env`）
 * @param {(msg: string) => void} [options.log]
 * @returns {string}
 */
export function loadInstanceId({ file = DEFAULT_INSTANCE_FILE, env = process.env, log = () => {} } = {}) {
  const fromEnv = String(env?.DSH_HOST_INSTANCE_ID || '').trim();
  if (fromEnv) return fromEnv;

  const saved = readInstanceId(file);
  if (saved) return saved;

  const instanceId = `inst_${crypto.randomBytes(12).toString('hex')}`;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    // 先写临时文件再 rename：宿主进程被杀时不会留下半截 JSON，
    // 否则下次启动读到坏文件会换 id，手机端就多出一条重复电脑。
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ instanceId, createdAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
    log(`instance 标识已生成：${instanceId.slice(0, 9)}…`);
  } catch (err) {
    log(`instance 标识落盘失败（本次仍可用，重启后会变）：${err.message}`);
  }
  return instanceId;
}

/**
 * 一步到位：实例标识 → 下发的 `hostId`。入口处调用一次即可。
 * @param {object} [options] 同 `loadInstanceId`
 * @returns {string} 形如 `host_1f7361d2da`
 */
export function resolveHostId(options = {}) {
  return hostIdFor(loadInstanceId(options));
}
