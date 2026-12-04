// base-domain.mjs —— 通道基础域名的**唯一来源**
//
// 背景（2026-12-02）：matrixboard.cn 要用于备案官网，NS 必须长期留在境内
// 接入商（百度云），因此 Cloudflare 侧的固定地址全部迁到通道专用域名
// aimobile.top。之前 'matrixboard.cn' 这个字面量散落在 12 处默认值里，
// 换域名要逐个找，容易漏。这里收口成一处。
//
// 优先级：环境变量 DSH_TUNNEL_BASE_DOMAIN > 下面的默认值。
// 自托管/私有部署可以用环境变量覆盖，不必改代码。
export const DEFAULT_BASE_DOMAIN = String(
  process.env.DSH_TUNNEL_BASE_DOMAIN || 'aimobile.top',
)
  .replace(/^\./, '')
  .toLowerCase();
