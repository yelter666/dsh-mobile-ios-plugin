// adapter/host-errors.mjs — 宿主 RemoteError → 协议错误码的唯一映射处
//
// 为什么单独成文件（2026-11-22）：这份映射是**整条写链路的刹车**。
// 真机事故里 `session/attachment-invalid` 没进映射表，兜底 4500（= 可重试），
// 客户端按退避无限重放同一个 submissionId，于是队首永不放手、后面所有发送全堵死。
// 映射规则必须能被命令行断言覆盖，而不是埋在 cordis 适配器里只能靠真机试。

import { fail } from '../protocol.mjs';

// 宿主 RemoteError.code → 我们的协议错误码。
// 宿主码来自 dsh-typert-protocol / 各控制器源码（gateway/bad-request、
// session/not-found、session/agent-busy、workspace/not-found 等）。
export const HOST_CODE_MAP = {
  'session/not-found': 4011,
  'workspace/not-found': 4011,
  'session/agent-busy': 4007,
  'session/wait-timeout': 4007,
  'gateway/bad-request': 4400,
  'gateway/internal': 4500,
  'gateway/signature-invalid': 4400,
  'gateway/context-unavailable': 4021,
  // 2026-11-22 真机事故（日志实证 247 次重放）：
  // `session/attachment-invalid` 此前没进映射表 → 落到兜底 4500（= 可重试），
  // 客户端按退避无限重放**同一个 submissionId**。后果是连锁的：
  //   1) 队首永不放手（WriteQueue 保序），后面所有 appendMessage 全被堵住
  //      → 历史会话「发不出去、只有 3 条待发送」；
  //   2) createTask 每次重试都会**再建一个空会话**（宿主 create 成功、prompt 被拒）
  //      → 侧栏被空占位刷屏，而用户看到的是「新建毫无反应」。
  // 这是确定性失败（模型不支持图片 / 图片超限 / receipt 失效），不可重试：
  // 归 4400（fixRequest），文案直接告诉用户下一步怎么改。
  'session/attachment-invalid': 4400,
  'session/model-unavailable': 4400,
  // 2026-12-06（iOS 会话出清单，本会话落地）：新建工作区填的目录在电脑端不存在 /
  // 不是目录 / 没权限时，宿主抛 `workspace/invalid-path`（app.asar 实证：
  // `new RemoteError('workspace/invalid-path', 'cannot create a Workspace at "…"', { path })`）。
  // 同属确定性失败：同一个路径重试一百次也不会变成可用的目录，兜底 4500 只会让
  // 客户端白刷一轮退避（与 11-22 的 attachment-invalid 同一类账）。
  'workspace/invalid-path': 4400,
  // 2026-12-06 整批清账：下面这一组都属于「用户输入/选择本身不成立」的确定性失败
  // ——同一个请求重发多少次，电脑端的答案都不会变。兜底成 4500（可重试）只会让
  // 客户端按退避空转，还把真实原因埋进「请重试」里。
  // 每个码的 details 形状见宿主 `RemoteErrorDetailsMap`（app.asar 实证）。
  'session/title-invalid': 4400,        // { sessionId } 标题为空 / 超长
  'workspace/name-conflict': 4400,      // { name } 同名分组已存在
  'session/fork-unavailable': 4400,     // { sessionId } 该会话不支持分叉
  'session/migration-required': 4400,   // { sessionId } 需先在电脑端打开一次完成迁移
  'settings/rejected': 4400,            // { ns } 设置写入被电脑端拒绝
  'credential/rejected': 4400,          // { ref } 凭据被电脑端拒绝
  'workspace/move-invalid': 4400,       // { workspaceId, sessionId, beforeSessionId? } 移动目标非法
  'session/queue-item-not-found': 4400, // { itemId } 排队消息已被电脑端取走
  // 刻意**不**收进 4400：`workspace/session-active`（{ sessionId, activity }）在宿主里是
  // 「归档运行中会话但没带 stopActivity」的忙语义——会话停下来之后重试是能成的，
  // mock 也用 4007 表达同一件事。改 4400 会让客户端放弃重试，还会跟 mock 语义分裂。
  // REST 层的归档动作本就直接带 stopActivity=true 规避，这里保持兜底 4500 即可。
};

/**
 * 附件被宿主拒绝时，把宿主 reason 翻成一句能行动的中文。
 *
 * reason 的取值来自宿主 `RemoteErrorDetailsMap['session/attachment-invalid']`
 * （app.asar 实证：`{ reason: string }`），常见的几个：
 *   · MODEL_DOES_NOT_SUPPORT_IMAGES —— 当前模型不接受图片输入（新建会话跟电脑端默认走）；
 *   · IMAGES_TOO_LARGE / TOO_MANY_IMAGES —— 图片总体积 / 张数超限；
 *   · FILE_TOO_LARGE / FILE_EMPTY / INVALID_BASE64 —— 通用文件那一侧被拒。
 * 认不出来也要把 reason 原样带上：排查时不能只剩一句「附件无效」。
 */
export function attachmentRejectionMessage(reason) {
  switch (String(reason || '')) {
    case 'MODEL_DOES_NOT_SUPPORT_IMAGES':
      return '这个模型不接受图片输入 — 换成支持图片的模型，或去掉图片再发。';
    case 'IMAGES_TOO_LARGE':
      return '图片总量超过电脑端限额 — 少选几张，或换小一点的原图再发。';
    case 'TOO_MANY_IMAGES':
      return '图片张数超过电脑端限额 — 少选几张再发。';
    case 'FILE_TOO_LARGE':
      return '文件超过电脑端限额 — 换小一点的文件再发。';
    default:
      return reason
        ? `附件被电脑端拒绝（${reason}）— 去掉附件或换一张再试。`
        : '附件被电脑端拒绝 — 去掉附件或换一张再试。';
  }
}

export function isHostRemoteError(err) {
  return err && typeof err === 'object' && err.isDSHRemoteError === true;
}

/**
 * 确定性失败（进 4400 那一档）的「下一步怎么办」文案。
 *
 * 这些码重试无意义，必须直接告诉用户去哪儿改；不给文案就只剩一句机器码，
 * 面板 / 日志 / 真机截图都得靠人脑翻译。
 */
const HOST_FIXED_MESSAGES = {
  'session/model-unavailable':
    '这台电脑当前没有可用模型 — 请在电脑端选一个模型（或清掉手机上新任务选的模型）后再发。',
  'workspace/invalid-path':
    '这个目录在电脑端不存在或没权限 — 到电脑端确认目录路径后再试。',
  'session/title-invalid':
    '这个标题电脑端不接受（可能为空或太长）— 换一个短一点的标题再试。',
  'workspace/name-conflict':
    '电脑端已经有一个同名分组 — 换一个名字再试。',
  'session/fork-unavailable':
    '这个任务不支持分叉 — 换一个任务分叉，或在电脑端操作。',
  'session/migration-required':
    '这个任务需要先在电脑端打开一次完成迁移 — 迁移后再从手机进入。',
  'settings/rejected':
    '电脑端拒绝了这次设置修改 — 到电脑端检查该项设置后再试。',
  'credential/rejected':
    '电脑端拒绝了这份凭据 — 到电脑端重新填写后再试。',
  'workspace/move-invalid':
    '这个任务移不进目标分组 — 刷新列表后再试，或在电脑端拖动分组。',
  'session/queue-item-not-found':
    '这条排队消息电脑端已经处理过了 — 刷新一下列表，不用重发。',
};

// details 里值得进日志的字段：都是字符串，且直接回答「用户填 / 选了哪个东西」。
// 别的字段（activity 数组之类）不进 detail，避免日志被整块数据撑爆。
const DETAIL_FIELDS = ['path', 'name', 'ns', 'ref', 'itemId', 'sessionId', 'workspaceId'];

/**
 * 翻译一个宿主错误。
 *
 * 宿主 `details` 带着机器可读原因（zod details 对象，例如
 * `{ reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' }` 或 `{ path: '/Users/x/不存在' }`）。
 * 此前整块丢掉，日志里只剩一个 `4500`，谁也没法判断到底是「附件坏了」还是
 * 「模型不吃图片」还是「目录写错了」。
 */
export function toGatewayError(err, method) {
  if (isHostRemoteError(err)) {
    const code = HOST_CODE_MAP[err.code] ?? 4500;
    const reason = typeof err.details?.reason === 'string' ? err.details.reason : '';
    // 出错对象 / 目录 / 设置项带出来才知道用户填了哪一个，否则日志只有
    // 「路径无效」「同名」这类结论，复现时还是得靠猜。
    const fields = DETAIL_FIELDS
      .map((key) => (typeof err.details?.[key] === 'string' ? `${key}=${err.details[key]}` : ''))
      .filter(Boolean)
      .join(' ');
    const message = err.code === 'session/attachment-invalid'
      ? attachmentRejectionMessage(reason)
      : (HOST_FIXED_MESSAGES[err.code] ?? (code === 4500 ? `宿主错误：${err.code}` : undefined));
    return fail(code, message, {
      detail: `host=${err.code} method=${method}`
        + `${reason ? ` reason=${reason}` : ''}${fields ? ` ${fields}` : ''}`,
      hostCode: err.code,
      ...(reason ? { reason } : {}),
    });
  }
  return fail(4500, '宿主调用异常', {
    detail: `method=${method} ${err?.name || 'Error'}: ${err?.message || String(err)}`,
  });
}
