import fs from 'node:fs';

/**
 * 开发机白名单的取值来源（`entitlement.mjs` 的 `devDevices`）。
 *
 * 三处合并，任一命中就算：
 *   1. 显式配置 `config.devDevices`（数组，运营可写死）；
 *   2. 环境变量 `DSH_DEV_DEVICES`（逗号 / 空格分隔，适合临时跑一次）；
 *   3. 本机文件 `~/.dsh/mobile-access/dev-devices.json`（推荐，改完 2 秒内生效）。
 *
 * 三处都是**本机**配置：代码里不写任何人的设备号，插件仓库是公开的。
 *
 * 文件格式（多写一个字段会被忽略，不报错）：
 * ```json
 * { "version": 1, "devices": ["dev_1a2b3c4d", "ins_9f8e7d6c"] }
 * ```
 * 值可以是 deviceId（`dev_` 前缀）、installId（`ins_` 前缀或 UUID 形态）：
 * 重配对会换 deviceId 但 installId 不变，所以推荐写 installId。
 *
 * 读不到文件、JSON 坏了、字段类型不对——一律当空表。
 * 这个方向不能错：豁免配置出错时必须**不豁免**，绝不能因此放开远程。
 */
export const DEV_DEVICES_FILE_NAME = 'dev-devices.json';

// 三类合法值：
//   dev_xxxxxxxx  配对时生成的设备号
//   ins_xxxxxxxx  显式前缀的安装号（测试/脚本用）
//   UUID          iOS 客户端上报的 installId 原样（真实形态就是裸 UUID）
const DEVICE_ID_RE = new RegExp(
  '^(dev[_-][A-Za-z0-9_-]{4,}'
  + '|ins[_-][A-Za-z0-9_-]{4,}'
  + '|[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})$',
);

/** 只收长得像设备号的值，挡掉手写配置里的注释、空行、模板残留；顺手去重。 */
export function normalizeDevDevices(value) {
  const raw = Array.isArray(value) ? value : [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (DEVICE_ID_RE.test(id)) seen.add(id);
  }
  return [...seen];
}

export function createDevDeviceSource({
  file = null,
  extra = [],
  env = process.env,
  log = () => {},
  now = () => Date.now(),
  refreshMs = 2000,
} = {}) {
  const fromExtra = normalizeDevDevices(extra);
  const fromEnv = normalizeDevDevices(String(env.DSH_DEV_DEVICES || '').split(/[\s,]+/).filter(Boolean));

  let cachedFile = [];
  let cachedMtime = -1;
  let lastCheck = -Infinity;
  let lastError = null;

  const readFile = () => {
    if (!file) return [];
    const t = now();
    if (t - lastCheck < refreshMs) return cachedFile;
    lastCheck = t;
    try {
      const stat = fs.statSync(file);
      if (stat.mtimeMs === cachedMtime) return cachedFile;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const list = normalizeDevDevices(Array.isArray(parsed) ? parsed : parsed?.devices);
      cachedFile = list;
      cachedMtime = stat.mtimeMs;
      lastError = null;
      // 只报条数，不把设备号写进日志（日志会被贴到 issue 里）
      log(`订阅：开发机白名单 ${list.length} 台（${DEV_DEVICES_FILE_NAME}）`);
      return cachedFile;
    } catch (err) {
      cachedFile = [];
      cachedMtime = -1;
      if (err.code === 'ENOENT') { lastError = null; return cachedFile; }
      // 同一份坏文件只吵一次，避免每次请求刷屏
      if (lastError !== err.message) {
        lastError = err.message;
        log(`订阅：开发机白名单读取失败（${err.message}），按未配置处理`);
      }
      return cachedFile;
    }
  };

  return function current() {
    return [...new Set([...fromExtra, ...fromEnv, ...readFile()])];
  };
}
