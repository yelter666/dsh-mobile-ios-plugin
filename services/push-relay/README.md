# dsh-push-relay —— 推送中继

桌面端与手机之间的远程推送中转。**APNs 的 `.p8` 只存在这里**，桌面端永不持有。

```
手机 ──(hello: apnsToken+previewKey)──▶ 网关 ──(POST /v1/devices)──▶ 中继
                                          │                          │
    ◀── APNs 通知（密封预览）──────────────┼──────────────────────────┘
                                          └──(POST /v1/events)──▶ 中继 ──▶ APNs
```

## 端点

| 方法 | 路径 | 用途 |
|---|---|---|
| `GET` | `/healthz` | 存活 + 环境，不返回任何密钥信息 |
| `POST` | `/v1/devices` | 设备注册（网关代手机调用） |
| `POST` | `/v1/events` | 事件上报 → APNs 投递 |

配了 `RELAY_TOKEN` secret 时，两个 POST 都必须带 `x-dsh-relay-token` 头；`/healthz` 不受影响。

## 载荷契约（与 `ios/Shared/DSHPushCrypto.swift`、NSE 严格一致）

```jsonc
{
  "aps": {
    "alert": { "title": "占位文案", "body": "占位文案" },
    "mutable-content": 1,              // NSE 介入解密的前提
    "sound": "default",
    "category": "dsh.approval"         // 仅 kind=attention 且带 todoId
  },
  "taskId": "tsk_…",                   // aps 外层 → iOS userInfo 根级
  "todoId": "todo_…",                  // 可选
  "kind": "attention" | "completed",
  "sealedPreview": "base64(AES-256-GCM combined)"
}
```

- 密钥 32 字节 / 64 位 hex，由手机生成经 `hello` 上报；
- 密文 = `nonce(12) + ciphertext + tag(16)` → base64；明文 = `{"t":标题,"b":正文}`；
- **加密失败不发明文**，宁可用占位文案；
- 通知正文不放任务正文（锁屏可见），真实内容只在 `sealedPreview` 里。

## 去重与限频

- 去重：`taskId + todoId + kind` 600 秒内只投一次（桌面重试/WS 重放防护）；
- 限频：同一 `installId` 每分钟 20 条，超出 429 + `retryAfterMs`；
- 桌面端另有本地 20 条/分钟闸门，先拦一层再打网络；
- APNs 回 410（设备令牌失效）时顺手摘除注册，避免每次都打一堵墙。

## APNs 环境：默认 `auto`

`APNS_ENVIRONMENT` 三态：

| 值 | 行为 | 适用 |
|---|---|---|
| `auto`（默认） | 先打 production；APNs 回 `BadDeviceToken` 说明令牌不属于该环境 → 换另一个环境重试一次，命中环境记进 KV（30 天） | 同一个中继同时服务 Xcode ⌘R 的 Debug 包与 TestFlight 包 |
| `production` | 只打 `api.push.apple.com`，不回退 | 只发正式包的自托管场景 |
| `development` | 只打 `api.sandbox.push.apple.com`，不回退 | 只发内测包的自托管场景 |

为什么必须有 `auto`：sandbox 令牌打到 production 一定 `BadDeviceToken`、反之亦然，环境写死必然
有一边永远收不到；而收不到时面板只会显示「已投递」，排查代价极高。换包/重装（令牌变化）时
注册会顺手作废环境缓存，不会拿着新令牌去旧环境白打一次。

只有 `BadDeviceToken` 触发回退——`DeviceTokenNotForTopic`、410、JWT 过期、网络都不换环境
（换环境只会白打一次并掩盖真实原因）。

## 部署

```bash
# 0) 只需一次登录（或改用 CLOUDFLARE_API_TOKEN）
npx wrangler login

# 1) 一键部署：KV → secrets → deploy → 绑 push.matrixboard.cn → 回填插件配置
bash tools/deploy-push-relay.sh --check     # 先体检，不碰云端
bash tools/deploy-push-relay.sh --dry-run   # 看将要做什么
bash tools/deploy-push-relay.sh             # 真跑
```

脚本幂等，可反复跑；`.p8` / Team ID / bundle id 都能自动探测（Team ID 读 iOS 工程的
`DEVELOPMENT_TEAM`，bundle id 取主 App——扩展 id 是它的前缀，抓错会 `BadTopic`）。

手动部署（顺序不能反）：

```bash
cd services/push-relay
wrangler kv namespace create DEVICES       # 把返回的 id 填进 wrangler.toml
wrangler secret put APNS_TEAM_ID           # 10 位 Team ID
wrangler secret put APNS_KEY_ID            # .p8 的 Key ID
wrangler secret put APNS_PRIVATE_KEY       # .p8 全文（含 BEGIN/END 行）
wrangler secret put RELAY_TOKEN            # 可选，与网关 pushRelayToken 一致
wrangler deploy
```

`wrangler.toml` 里 `routes` 已指向 `push.matrixboard.cn`（workers.dev 在国内被 DNS 污染，
必须自有域名）。部署完成后把地址填进 `gateway/src/distribution-config.mjs` 的
`DISTRIBUTION_PUSH.endpoint`（脚本会自动回填），重发插件版本后面板才出现「手机通知」分区。

## 测试

```bash
node test/worker.mjs     # 43 断言：闸门/注册/载荷/去重/限频/410 摘除/环境自动识别
node verify-apns.mjs …   # 真实投递给 APNs sandbox（需 .p8 与真机 token）
```

`test/worker.mjs` 用内存 KV + 注入 `postApns`，不联网；真实投递只能靠 `verify-apns.mjs`。
