// test/plugin-update-check.mjs — 面板「插件更新」不得由渲染进程直连 registry（2026-12-07）
//
// 真机事故：面板在宿主的 dsh-app:// 页面里 fetch('https://registry.npmjs.org/…') 一律
// `Failed to fetch`（页面 CSP / Electron 网络栈拦掉，官方源与 npmmirror 两个都灭），
// 用户只看到「更新源暂不可达」。修复方向：查询搬到网关进程，面板只问 /plugin/latest。
//
// 本套件用 DOM 桩加载真实 client.js，断言三件事：
//   1) 网关给了版本 → 面板按它显示「发现新版本」，且**一次都没**直连 registry；
//   2) 网关说两源都 404 → 判为「尚未发布」，不是「不可达」；
//   3) 老网关没有该端点（404）→ 仍退回渲染进程直连，不把老宿主当断网。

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
function makeHarness({ mode = 'gateway', gatewayMissing = false } = {}) {
  const body = makeEl('body');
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
    window: { matchMedia: () => ({ matches: false }), __ModuleLoader__: { load(mod) { captured.mod = mod; } } },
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
  const ctx = {
    get: () => null,
    slots: {
      inject: (name, fn) => { footerRender = fn; return () => {}; },
      register: (cfg, renderFn) => {
        registeredEl = typeof renderFn === 'function' ? renderFn({ wide: true }) : null;
        return { dispose() {} };
      },
    },
  };
  return { mod, ctx, body, calls, getTrigger: () => registeredEl, setFooter: () => footerRender?.({ wide: true }) };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 打开面板 → 点「插件更新」→ 等联网回来。 */
async function clickUpdate(h) {
  h.mod.apply(h.ctx);
  await sleep(200);
  h.setFooter();
  // 面板是懒挂载：先点注册出来的入口，panel 才进 DOM。
  h.getTrigger()?.click();
  await sleep(80);
  const btn = queryTree(h.body, '.dsh-mios-upd')[0];
  btn?.click();
  await sleep(250);
  return btn;
}

console.log('\n▶ 插件更新检查：走网关，不直连 registry\n');

// 1. 网关给出新版本：面板必须按它显示，且零次直连 registry
{
  const h = makeHarness({ mode: 'gateway' });
  const btn = await clickUpdate(h);
  const texts = allTexts(h.body).join(' | ');
  check('面板有「插件更新」入口', !!btn, 'button missing');
  check('网关端点被请求', h.calls.some((c) => c.url.includes('/mobile/v1/plugin/latest')), JSON.stringify(h.calls));
  check('没有直连任何 registry（真机上这条必 Failed to fetch）',
    !h.calls.some((c) => /registry\.npmjs\.org|registry\.npmmirror\.com/.test(c.url)), JSON.stringify(h.calls.map((c) => c.url)));
  check('弹窗显示发现新版本 v9.9.9', /发现新版本 v9\.9\.9/.test(texts), texts.slice(0, 200));
  check('弹窗不再出现「更新源暂不可达」', !/更新源暂不可达/.test(texts), texts.slice(0, 200));
}

// 2. 网关说两源都 404：判为「尚未发布」，不是「不可达」
{
  const h = makeHarness({ mode: 'gateway-404' });
  await clickUpdate(h);
  const texts = allTexts(h.body).join(' | ');
  check('全源 404 → 提示「尚未发布 / 本地开发版」', /尚未发布|本地开发版/.test(texts), texts.slice(0, 200));
  check('全源 404 不报「不可达」', !/更新源暂不可达/.test(texts), texts.slice(0, 200));
}

// 3. 网关两源都连不上：显示具体源与原因，不是干巴巴一句
{
  const h = makeHarness({ mode: 'gateway-dead' });
  await clickUpdate(h);
  const texts = allTexts(h.body).join(' | ');
  check('两源失败 → 仍报不可达', /更新源暂不可达/.test(texts), texts.slice(0, 200));
  check('不可达文案带出是哪个源失败', /registry\.npmjs\.org|Failed to fetch/.test(texts), texts.slice(0, 200));
}

// 4. 老网关没有该端点（404）：退回渲染进程直连，最后由「不可达」兜底——
//    重点是别在网关 404 时直接摆烂，也别崩。
{
  const h = makeHarness({ gatewayMissing: true });
  await clickUpdate(h);
  const texts = allTexts(h.body).join(' | ');
  check('老网关 404 → 仍尝试渲染进程直连', h.calls.some((c) => /registry\.npmjs\.org/.test(c.url)), JSON.stringify(h.calls.map((c) => c.url)));
  check('老网关 404 + 直连失败 → 给出不可达提示（不空白）', /更新源暂不可达/.test(texts), texts.slice(0, 200));
}

console.log(`\n结果：${pass} 通过 / ${failures.length} 失败\n`);
if (failures.length) process.exit(1);
