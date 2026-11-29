// test/locale.mjs — 面板语言表静态校验
//
// 面板是注入到宿主 webview 的单文件模块（lib/client.js），没有打包器、
// 也没有单测框架能直接加载它。所以这里做**静态**检查，专抓 i18n 最容易犯的两类错：
//   1. 用了 `tr('中文')` 却没在字典里登记 → 英文界面漏一句中文（比全中文更难看）；
//   2. 字典里登记了却没人用 → 改文案后留下的死键，越积越多没人敢删。
// 另外钉住入口本身：语言按钮存在、状态用 aria-pressed 表达、切语言会整体重挂。

import fs from 'node:fs';
import path from 'node:path';

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

console.log('\n面板语言表（i18n）静态校验\n');

const file = path.join(import.meta.dirname, '..', 'lib', 'client.js');
const src = fs.readFileSync(file, 'utf8');

// ── 字典解析 ──────────────────────────────────────────────────────────────
const dictStart = src.indexOf('dict: {');
const dictEnd = src.indexOf('\n\t\t\t\t},', dictStart);
check('找得到 en 字典块', dictStart > 0 && dictEnd > dictStart);
const block = src.slice(dictStart, dictEnd);
const keys = [...block.matchAll(/'((?:[^'\\]|\\.)*)':/g)].map((m) => m[1])
  .filter((k) => /[\u4e00-\u9fa5]/.test(k));

check('字典规模合理（≥ 40 条）', keys.length >= 40, `${keys.length} 条`);
check('字典无重复键', new Set(keys).size === keys.length);

// ── 调用与字典是否对齐 ────────────────────────────────────────────────────
// `tr(PANEL_TITLE)` 这类间接调用：常量值也要算作「被用到」。
const constants = [...src.matchAll(/const (PANEL_TITLE|BANNER_LABEL) = '([^']+)'/g)]
  .map((m) => m[2]);
const used = new Set([
  ...[...src.matchAll(/\btrf?\(\s*'((?:[^'\\]|\\.)*)'/g)].map((m) => m[1]),
  ...constants,
]);
const usedChinese = [...used].filter((u) => /[\u4e00-\u9fa5]/.test(u));

const missing = usedChinese.filter((u) => !keys.includes(u));
check('用到的中文文案都已登记译文', missing.length === 0, missing.join(' | '));

const dead = keys.filter((k) => !used.has(k));
check('字典里没有死键', dead.length === 0, dead.join(' | '));

// ── 入口本身 ──────────────────────────────────────────────────────────────
check('语言表至少支持中英两门', /zh:\s*\{[^}]*label/.test(src) && /en:\s*\{[^}]*label/.test(src));
check('语言按钮挂在面板头部', src.includes("langBtn.className = 'dsh-mios-lang'"));
check('按钮位置：更新按钮之后、关闭按钮之前',
  src.includes("header.append(dot, title, updBtn, langBtn, close);"));
check('交互状态用 aria-pressed 表达', src.includes("langBtn.setAttribute('aria-pressed'"));
check('切语言会整体重挂面板（避免漏改某一行）',
  /setLocale\(localeId === 'zh' \? 'en' : 'zh'\);\s*\n\s*\/\/[^\n]*\n\s*removePanel\(\);\s*\n\s*showPanel\(\);/.test(src));
check('选择已持久化', src.includes("const LOCALE_KEY = 'dsh-mios-locale'") && src.includes('localStorage?.setItem(LOCALE_KEY'));
check('缺译回退原文（不会显示 key 或空串）', /return \(dict && dict\[text\]\) \|\| text;/.test(src));
check('占位符未提供时保留原样', src.includes('.replace(/\\{(\\w+)\\}/g'));

console.log(`\n结果：${pass} 通过 / ${failures.length} 失败\n`);
if (failures.length) process.exitCode = 1;
