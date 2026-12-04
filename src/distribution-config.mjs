// distribution-config.mjs — 分发形态的固定地址开通服务配置（唯一来源）
//
// 部署 services/tunnel-enroll（Cloudflare Workers）后，把返回的 workers.dev
// 地址与分发 enroll 凭证填在这里。这两个值**可以随插件公开分发**：
//   · 泄露后果仅是「别人能在 matrixboard.cn 下开自己的隧道」，限速 + 撤销兜底；
//   · zone 级 API Token 在 Worker secret 里，永远不出服务端。
// 运营侧改这里 + npm publish 即完成轮换。

import { DEFAULT_BASE_DOMAIN } from './base-domain.mjs';

export const DISTRIBUTION_TUNNEL = {
  /** 开通服务地址（已部署并绑定自有域名，workers.dev 在国内被 DNS 污染不可用） */
  endpoint: 'https://enroll.aimobile.top',
  /** 分发 enroll 凭证；null = 未配置（面板退回自托管引导） */
  enrollToken: 'dsh-enroll-216d924894ccb350b0908fd9d1c7e14dc5058134e7643ecc61fa9c5ca961c1a6',
  baseDomain: DEFAULT_BASE_DOMAIN,
};

// 推送中继（Phase B）。与开通服务同一套分发思路：地址可随插件公开，
// APNs .p8 **只在 Worker secret**，桌面端永不持有。
//
// endpoint=null 时 features.push=false、面板隐藏「手机通知」整块——
// 这与中继上线前的行为完全一致，不会出现「点了没反应」的死按钮。
export const DISTRIBUTION_PUSH = {
  /** 部署 services/push-relay 后填 https://push.aimobile.top */
  endpoint: 'https://push.aimobile.top',
  /** 可选：注册闸门令牌（与 Worker 的 RELAY_TOKEN secret 对应）。null = 不校验。 */
  relayToken: 'dsh-relay-869f6c990bf0bc6cc3f21b5d3e722d99b06299cc8d898d04',
};
