// run-push-relay-worker.mjs — 在两种目录布局下定位并运行推送中继测试：
//   · 私有 monorepo：<root>/gateway/test/ → <root>/services/push-relay/
//   · 公开发布仓（包根=仓库根）：test/ → services/push-relay/
// publish-plugin 同步会把 services/push-relay 一并带进公开仓，二者路径不同。
// 与 run-enroll-worker.mjs 同一手法；直接写死 ../services 会在公开仓落到仓库外。
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const candidates = [
  path.resolve(here, '../../services/push-relay/test/worker.mjs'), // 私有 monorepo
  path.resolve(here, '../services/push-relay/test/worker.mjs'), // 公开发布仓
];
const target = candidates.find((p) => existsSync(p));
if (!target) {
  console.error(`✗ 找不到推送中继测试（尝试：\n  ${candidates.join('\n  ')}）`);
  process.exit(1);
}
await import(pathToFileURL(target).href);
