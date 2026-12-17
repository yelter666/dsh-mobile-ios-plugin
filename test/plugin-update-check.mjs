// test/plugin-update-check.mjs — 面板「新版本」徽标：走网关、不直连 registry、点击跳插件页
//
// 真机事故（2026-12-07）：面板在宿主的 dsh-app:// 页面里直连 registry 一律 `Failed to fetch`
// （CSP / Electron 网络栈拦掉），修复方向是把查询搬到网关进程，面板只问 /plugin/latest。
//
// 2026-12-17 裁定：更新方式改为静默检测 + 带光晕的「新版本 ↑」按钮 + 点击直达
// DSH 内置插件详情页（openBundle），不再弹窗、不再自行下载安装。
//
// 本套件用 DOM 桩加载真实 client.js，断言：
//   1) 网关给了新版 → 按钮变「新版本 ↑」带 has-update，且**一次都没**直连 registry；
//   2) 点按钮 → 调 pluginNavigation.openBundle，不弹窗、不下载；
//   3) 两源 404 / 连不上 / 老网关无端点 → 静默、不弹窗、不直连，按钮保持「插件更新」不崩。

import { readFileSync } from 'node:fs';
import vm from 'node:vm';

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

function makeEl(tag = 'div') {
  const el = {
    tagName: tag.toUpperCase(), children: [], className: '', _text: '', value: '',
    style: { cssText: '', setProperty() {} }, listeners: {}, id: '', type: '', disabled: false,
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); }, remove(c) { this._set.delete(c); },
      toggle(c, on) { if (on === undefined) on = !this._set.has(c); on ? this._set.add(c) : this._set.delete(c); },
      contains(c) { return this._set.has(c); },
    },
    get textContent() { return this._text; },
    set textContent(v) { this._text = String(v); this.children = []; },
    append(...els) { for (const e of els) { e._parent = this; this.children.push(e); } },
    insertBefore(el, ref) {
      el._parent = this;
      const i = ref ? this.children.indexOf(ref) : -1;
      if (i >= 0) this.children.splice(i, 0, el); else this.children.push(el);
      return el;
    },
    remove() { this._removed = true; const i = (this._parent?.children || []).indexOf(this); if (i >= 0) this._parent.children.splice(i, 1); },
    setAttribute(k, v) { this[k] = v; },
    getAttribute(k) { return this[k] || ''; },
    removeAttribute(k) { delete this[k]; },
    select() { this._selected = true; }, focus() { this._focused = true; },
    setSelectionRange(a, b) { this._range = [a, b]; },
    addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); },
    removeEventListener(ev, fn) { if (this.listeners[ev]) this.listeners[ev] = this.listeners[ev].filter((f) => f !== fn); },
    querySelector(sel) { return queryTree(this, sel)[0] || null; },
    querySelectorAll(sel) { return queryTree(this, sel, [], true); },
    click() { if (this.disabled) return; (this.listeners.click || []).slice().forEach((fn) => fn({ target: this, stopPropagation() {} })); },
    replaceChildren(...els) { for (const c of this.children) c._parent = null; this.children = []; for (const e of els) { e._parent = this; this.children.push(e); } },
    insertAdjacentHTML(pos, html) { const d = makeEl(); d._text = html; this.append(d); },
    get innerHTML() { return this._text || ''; },
    set innerHTML(v) { this._text = v; this.children = []; },
    closest(sel) { let cur = this; while (cur) { if (sel.startsWith('.') ? (cur.className || '').split(/\s+/).includes(sel.slice(1)) : cur.tagName === sel.toUpperCase()) return cur; cur = cur._parent; } return null; },
  };
  return el;
}
function queryTree(root, sel, out = [], all = false) {
  for (const c of (root.children || []).slice()) {
    c._parent = root;
    let hit = false;
    if (sel.startsWith('#')) hit = c.id === sel.slice(1);
    else if (sel.startsWith('.')) hit = (c.className || '').split(/\s+/).includes(sel.slice(1));
    else hit = c.tagName === sel.toUpperCase();
    if (hit) { out.push(c); if (!all) return out; }
    queryTree(c, sel, out, all);
    if (out.length && !all) return out;
  }
  return out;
}
function allTexts(root, out = []) {
  if (root._text) out.push(root._text);
  for (const c of root.children || []) allTexts(c, out);
  return out;
}

/**
 * @param {object} opts
 * @param {'gateway'|'gateway-404'|'gateway-dead'} [opts.mode]
 *   gateway      网关给出新版本
 *   gateway-404  网关说所有源都 404（尚未发布）
 *   gateway-dead 网关说两源都连不上
 */
function makeHarness({ mode = 'gateway', gatewayMissing = false, navAtApply = true } = {}) {
  const body = makeEl('body');
  const openWindowCalls = [];
  const documentStub = {
    body, head: makeEl('head'), documentElement: makeEl('html'),
    createElement: (t) => makeEl(t),
    getElementById: (id) => queryTree(body, '#' + id)[0] || null,
    addEventListener() {}, removeEventListener() {},
    execCommand: () => true,
    querySelector(sel) { return queryTree(body, sel)[0] || null; },
  };
  const calls = [];
  const fetchStub = async (url, opts) => {
    const method = opts?.method || 'GET';
    calls.push({ url: String(url), method });
    const u = String(url);
    if (u.includes('/health')) return { ok: true, json: async () => ({ ok: true }) };
    if (u.includes('/mobile/v1/desktop/summary') || u.includes('/summary')) {
      return { ok: true, json: async () => ({ ok: true, version: '0.5.1', tunnel: { executable: 'found', state: 'stopped', mode: 'quick' } }) };
    }
    if (u.includes('/mobile/v1/plugin/latest')) {
      if (gatewayMissing) return { ok: false, status: 404, json: async () => ({ ok: false, error: { message: 'not found' } }) };
      if (mode === 'gateway') return { ok: true, json: async () => ({ ok: true, latest: '9.9.9', registry: 'https://registry.npmjs.org', attempts: [] }) };
      // 已是最新：latest 与 summary 的当前版本（0.5.1）一致
      if (mode === 'gateway-latest') return { ok: true, json: async () => ({ ok: true, latest: '0.5.1', registry: 'https://registry.npmjs.org', attempts: [] }) };
      if (mode === 'gateway-404') return { ok: true, json: async () => ({ ok: false, latest: null, attempts: [{ registry: 'https://registry.npmjs.org', ok: false, status: 404 }, { registry: 'https://registry.npmmirror.com', ok: false, status: 404 }] }) };
      return { ok: true, json: async () => ({ ok: false, latest: null, attempts: [{ registry: 'https://registry.npmjs.org', ok: false, error: 'Failed to fetch' }], error: 'registry.npmjs.org：Failed to fetch' }) };
    }
    // 渲染进程直连 registry：这正是线上炸掉的那条路。
    if (/registry\.npmjs\.org|registry\.npmmirror\.com/.test(u)) {
      throw new Error('Failed to fetch');
    }
    return { ok: true, json: async () => ({ ok: true }) };
  };

  const sandbox = {
    window: { matchMedia: () => ({ matches: false }), open: (url) => openWindowCalls.push(url),
      __ModuleLoader__: { load(mod) { captured.mod = mod; } } },
    document: documentStub,
    navigator: { clipboard: { writeText: async () => {} } },
    console: { log() {}, warn() {}, error() {}, debug() {} },
    setTimeout, clearTimeout,
    setInterval: () => 0, clearInterval: () => {},
    AbortController, AbortSignal,
    fetch: fetchStub,
    crypto: { randomUUID: () => '11111111-2222-3333-4444-000000000001' },
    localStorage: (() => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; })(),
    getComputedStyle: () => ({ backgroundColor: 'rgb(20,20,20)' }),
    require: (id) => id === 'react' ? {
      createElement: (tag, props, ...kids) => {
        const el = makeEl(tag);
        for (const [k, v] of Object.entries(props || {})) {
          if (k === 'onClick') el.addEventListener('click', v);
          else if (k === 'className') el.className = v;
          else el[k] = v;
        }
        for (const kid of kids) if (kid && kid.tagName) el.append(kid);
        return el;
      },
    } : {},
  };
  const captured = {};
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), sandbox);
  const mod = captured.mod.factory(sandbox.require);

  let footerRender = null;
  let registeredEl = null;
  const navCalls = [];
  const pluginNavigation = { openBundle: (id) => navCalls.push(id) };
  let navExposed = navAtApply; // false = 模拟 apply 时宿主尚未注入导航服务（真机根因）
  const ctx = {
    get: (name) => name === 'pluginNavigation' ? (navExposed ? pluginNavigation : null) : null,
    exposeNav: () => { navExposed = true; },
    slots: {
      inject: (name, fn) => { footerRender = fn; return () => {}; },
      register: (cfg, renderFn) => {
        registeredEl = typeof renderFn === 'function' ? renderFn({ wide: true }) : null;
        return { dispose() {} };
      },
    },
  };
  return { mod, ctx, body, calls, navCalls, openWindowCalls,
    getTrigger: () => registeredEl, setFooter: () => footerRender?.({ wide: true }) };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 打开面板 → 等静默检测联网回来，返回更新按钮元素。 */
async function openPanel(h) {
  h.mod.apply(h.ctx);
  await sleep(200);
  h.setFooter();
  // 面板是懒挂载：点注册出来的入口让 panel 进 DOM，showPanel 内会触发静默检测。
  h.getTrigger()?.click();
  await sleep(250);
  return queryTree(h.body, '#dsh-mios-upd')[0];
}

console.log('\n▶ 插件更新徽标：走网关，不直连 registry，点击跳插件页\n');

// 1. 网关给出新版本：按钮变光晕「新版本 ↑」，零直连 registry，点击 openBundle
{
  const h = makeHarness({ mode: 'gateway' });
  const btn = await openPanel(h);
  const texts = allTexts(h.body).join(' | ');
  check('面板有「插件更新」入口按钮', !!btn, 'button missing');
  check('网关端点被请求', h.calls.some((c) => c.url.includes('/mobile/v1/plugin/latest')), JSON.stringify(h.calls));
  check('没有直连任何 registry（真机上这条必 Failed to fetch）',
    !h.calls.some((c) => /registry\.npmjs\.org|registry\.npmmirror\.com/.test(c.url)), JSON.stringify(h.calls.map((c) => c.url)));
  check('按钮带光晕类 has-update', btn?.classList.contains('has-update') === true, btn?.className);
  check('按钮只显示「新版本 ↑」，不冗长写版本号', /^新版本\s*↑$/.test(allTexts(btn).join(' ').trim()), allTexts(btn).join(' '));
  check('版本号仍留在 tooltip（data-tip 即时气泡，不占面板宽度）', /v9\.9\.9/.test(btn?.['data-tip'] || ''), btn?.['data-tip']);
  check('按钮 tooltip 指向插件页', /点击前往插件页更新/.test(btn?.['data-tip'] || ''), btn?.['data-tip']);
  check('即时 tooltip 不用原生 title（原生要悬停 2-3 秒）', !btn?.title, String(btn?.title));
  check('静默检测不弹窗', !/modal-banner|发现新版本 v9\.9\.9/.test(texts), texts.slice(0, 160));

  // 点击 → openBundle，不弹窗、不下载、不跳官网
  btn?.click();
  await sleep(80);
  check('点按钮调 openBundle 打开内置插件详情页', h.navCalls[0] === 'dsh-mobile-ios', JSON.stringify(h.navCalls));
  check('点击不跳官网', h.openWindowCalls.length === 0, JSON.stringify(h.openWindowCalls));
  check('点击不触发自更新/下载', !h.calls.some((c) => c.url.includes('self-update')), JSON.stringify(h.calls.map((c) => c.url)));
}

// 2. 网关说两源都 404：静默、按钮保持「插件更新」、不弹窗、不直连
{
  const h = makeHarness({ mode: 'gateway-404' });
  const btn = await openPanel(h);
  check('全源 404 时按钮不亮（无新版本徽标）', btn?.classList.contains('has-update') === false, btn?.className);
  check('全源 404 不弹窗（静默）', !allTexts(h.body).join(' ').includes('更新源暂不可达'));
  check('全源 404 不直连 registry', !h.calls.some((c) => /registry\./.test(c.url)));
}

// 3. 网关两源都连不上：静默，按钮保持「插件更新」，不弹窗
{
  const h = makeHarness({ mode: 'gateway-dead' });
  const btn = await openPanel(h);
  check('两源失败时按钮不亮', btn?.classList.contains('has-update') === false, btn?.className);
  check('两源失败不弹窗（静默不打扰）', !allTexts(h.body).join(' ').includes('更新源暂不可达'));
}

// 4. 老网关没有该端点（404）：静默降级、按钮保持原状、不崩、不直连
{
  const h = makeHarness({ gatewayMissing: true });
  const btn = await openPanel(h);
  check('老网关无端点时按钮仍在', !!btn, 'button missing');
  check('老网关 404 时按钮不亮', btn?.classList.contains('has-update') === false, btn?.className);
  check('老网关 404 不直连 registry', !h.calls.some((c) => /registry\.npmjs\.org/.test(c.url)), JSON.stringify(h.calls.map((c) => c.url)));
}

// 5. 点击「插件更新」必有反馈（2026-12-17 修复「点了没反应」）
//    已是最新版本 → 弹窗明确提示「已是最新版本」，不跳转、不直连 registry。
{
  const h = makeHarness({ mode: 'gateway-latest' });
  const btn = await openPanel(h);
  check('已是最新时按钮无光晕', btn?.classList.contains('has-update') === false, btn?.className);
  btn?.click();
  await sleep(250);
  const texts = allTexts(h.body).join(' | ');
  check('点击后弹窗提示「已是最新版本」', texts.includes('已是最新版本'), texts.slice(0, 200));
  check('已是最新不跳转插件页', h.navCalls.length === 0, JSON.stringify(h.navCalls));
  check('点击检查仍走网关、不直连 registry', !h.calls.some((c) => /registry\./.test(c.url)), JSON.stringify(h.calls.map((c) => c.url)));
}

// 6. 点击时网关连不上 → 也弹窗给出明确提示，不再「没反应」
{
  const h = makeHarness({ mode: 'gateway-dead' });
  const btn = await openPanel(h);
  btn?.click();
  await sleep(250);
  const texts = allTexts(h.body).join(' | ');
  check('查询失败也弹窗（有可见反馈）', texts.includes('暂时无法确认最新版本'), texts.slice(0, 200));
}

// 7. 【根因回归】apply 时宿主尚未注入 pluginNavigation，点击时才可用 → 必须命中 openBundle
//    旧实现在 apply 时缓存 pluginNav=null，点击误判「拿不到」→ 跳官网（错误页面）。
{
  const h = makeHarness({ mode: 'gateway', navAtApply: false });
  const btn = await openPanel(h); // apply 时 get('pluginNavigation') 返回 null
  h.ctx.exposeNav();              // 点击前宿主才注入（真机时序）
  btn?.click();
  await sleep(80);
  check('apply 时无导航、点击时才注入 → 仍命中 openBundle', h.navCalls[0] === 'dsh-mobile-ios', JSON.stringify(h.navCalls));
  check('此场景不跳官网', h.openWindowCalls.length === 0, JSON.stringify(h.openWindowCalls));
}

// 8. 【不跳官网】始终拿不到宿主导航服务时，弹窗给手动路径，绝不 window.open 官网
{
  const h = makeHarness({ mode: 'gateway', navAtApply: false });
  const btn = await openPanel(h);
  btn?.click();
  await sleep(150);
  const texts = allTexts(h.body).join(' | ');
  check('拿不到导航时弹窗给出左侧插件页路径', /左侧.*插件.*dsh-mobile-ios/.test(texts), texts.slice(0, 240));
  check('拿不到导航时绝不跳官网', h.openWindowCalls.length === 0, JSON.stringify(h.openWindowCalls));
}

console.log(`\n结果：${pass} 通过 / ${failures.length} 失败\n`);
if (failures.length) process.exit(1);
