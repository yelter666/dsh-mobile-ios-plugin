#!/usr/bin/env node
// APNs 真实投递验证脚本（本地版，与 relay-worker.mjs 同一加密/签名契约）。
//
// 作用：中继部署前，用 .p8 直接向 APNs sandbox 发**真实**推送，验证：
//   1) .p8 有效（JWT 被 APNs 接受，非 403 InvalidProviderToken）；
//   2) 设备 token 有效（非 400 BadDeviceToken）；
//   3) 载荷契约正确（taskId/todoId 外层、category、mutable-content、sealedPreview）。
// 投递结果只认 APNs 的真实 HTTP 状态与响应体，绝不伪造成功。
//
// 用法：
//   node services/push-relay/verify-apns.mjs \
//     --key ~/.secrets/AuthKey_JLQ7QKPFUG.p8 \
//     --team 2K935VMV2G --kid JLQ7QKPFUG \
//     --token <APNs设备token的hex> \
//     --title "「跑集成测试」等你批准" --body "将写入 3 个文件，是否允许？" \
//     --preview-key <32字节hex密钥> \
//     --kind attention --task-id tsk_e2e --todo-id todo_e2e
//
//   --preview-payload out.json   额外把完整 APNs 载荷写到文件，
//                                供 `xcrun simctl push <udid> <bundle> out.json`
//                                本地注入触发 NSE（不依赖通知授权）。
//
// 退出码：0 = APNs 200；1 = 投递被拒（真实失败）；2 = 参数/环境错误。

import { createSign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createCipheriv, randomBytes } from 'node:crypto';
import http2 from 'node:http2';

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const keyPath = arg('key');
const teamId = arg('team');
const keyId = arg('kid');
const token = arg('token');
const title = arg('title') ?? '有请求等待你的决定';
const body = arg('body') ?? '「你的电脑」有内容需要你在手机上查看。';
const kind = arg('kind') ?? 'attention';
const taskId = arg('task-id') ?? 'tsk_e2e';
const todoId = arg('todo-id');
const previewKey = arg('preview-key');
const sandbox = (arg('env') ?? 'sandbox') === 'sandbox';

if (!keyPath || !teamId || !keyId || !token) {
  console.error('缺少参数：--key / --team / --kid / --token');
  process.exit(2);
}

// ---- 1. ES256 JWT（与 Worker/WebCrypto 同契约：r||s 即 IEEE P1363）----
function signJwt(pem) {
  const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const input = `${enc({ alg: 'ES256', kid: keyId })}.${enc({ iss: teamId, iat: Math.floor(Date.now() / 1000) })}`;
  // dsaEncoding 'ieee-p1363'：APNs 拒绝 DER 签名，要 r||s 拼接。
  const sig = createSign('SHA256').update(input).sign({ key: pem, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}

let jwt;
try {
  jwt = signJwt(readFileSync(keyPath, 'utf8'));
  console.log(`▸ JWT 已签发（kid=${keyId}, iss=${teamId}, ${jwt.length} 字节）`);
} catch (err) {
  console.error(`✗ 读密钥失败：${err.message}`);
  process.exit(2);
}

// ---- 2. 密封预览（与 ios/Shared/DSHPushCrypto.swift 同契约：
//         combined = nonce12 + ct + tag16, base64；明文 JSON {"t","b"}）----
function sealPreview() {
  if (!previewKey) return undefined;
  const key = Buffer.from(previewKey, 'hex');
  if (key.length !== 32) {
    console.error('✗ --preview-key 必须是 64 位 hex（32 字节）');
    process.exit(2);
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const plain = Buffer.from(JSON.stringify({ t: title, b: body }), 'utf8');
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const combined = Buffer.concat([iv, ct, cipher.getAuthTag()]);
  console.log('▸ 密封预览已生成（AES-256-GCM combined）');
  return combined.toString('base64');
}

// ---- 3. 载荷（契约见 relay-worker.mjs 头注释）----
const sealedPreview = sealPreview();
const payload = {
  aps: {
    alert: { title, body },
    'mutable-content': 1,
    sound: 'default',
    ...(kind === 'attention' && todoId ? { category: 'dsh.approval' } : {}),
  },
  taskId,
  ...(todoId ? { todoId } : {}),
  kind,
  ...(sealedPreview ? { sealedPreview } : {}),
};

const payloadPath = arg('preview-payload');
if (payloadPath) {
  writeFileSync(payloadPath, JSON.stringify(payload, null, 2));
  console.log(`▸ 载荷已写出：${payloadPath}（可 simctl push 注入触发 NSE）`);
}

// ---- 4. 真实投递（HTTP/2）----
const host = sandbox ? 'api.sandbox.push.apple.com' : 'api.push.apple.com';
const client = http2.connect(`https://${host}`);
client.on('error', (err) => {
  console.error(`✗ 连接失败：${err.message}`);
  process.exit(1);
});

const req = client.request({
  ':method': 'POST',
  ':path': `/3/device/${token}`,
  authorization: `bearer ${jwt}`,
  'apns-topic': 'com.yelter.dshmobile',
  'apns-push-type': 'alert',
  'apns-priority': '10',
  'apns-collapse-id': `dsh-${taskId}-${kind}`,
});
req.setEncoding('utf8');
req.write(JSON.stringify(payload));
req.end();

const started = Date.now();
let status = 0;
let responseBody = '';
req.on('response', (headers) => { status = Number(headers[':status']); });
req.on('data', (chunk) => { responseBody += chunk; });
req.on('end', () => {
  client.close();
  const ms = Date.now() - started;
  console.log(`▸ APNs 响应：HTTP ${status}（${ms}ms）${responseBody ? ` ${responseBody}` : ''}`);
  if (status === 200) {
    console.log('✓ 真实投递成功（APNs 已接受）');
    process.exit(0);
  }
  // 常见 reason 对照：
  //   InvalidProviderToken / InvalidClientCredentials → .p8 / kid / team 不对
  //   BadDeviceToken                                 → token 无效或环境不匹配
  //   DeviceTokenNotForTopic                         → bundle id 不对
  const hints = {
    InvalidProviderToken: 'JWT 被拒：检查 kid/team/.p8 是否同一把',
    BadDeviceToken: '设备令牌无效：token 抓错、或用了 production 环境发 sandbox token',
    DeviceTokenNotForTopic: 'apns-topic 与 App bundle id 不匹配',
    ExpiredProviderToken: 'iat 过旧，本机时钟偏差过大',
  };
  const reason = (() => { try { return JSON.parse(responseBody).reason; } catch { return ''; } })();
  // --probe-jwt-only：无真实设备 token 时的密钥探针——「BadDeviceToken」即证明
  // JWT 被真实 APNs 受理（.p8 / kid / iss / ES256 签名全链有效）。
  if (arg('probe-jwt-only')) {
    if (reason === 'BadDeviceToken') {
      console.log('✓ 探针通过：JWT 被 APNs 受理（.p8 签名链有效）');
      process.exit(0);
    }
    console.error('✗ 探针失败：JWT 未被受理');
    process.exit(1);
  }
  if (reason && hints[reason]) console.error(`✗ ${hints[reason]}`);
  process.exit(1);
});
