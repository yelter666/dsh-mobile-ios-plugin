// test/cloudflared-prompt.mjs — cloudflared 安装指令必须跟随面板语言（2026-12-10）
//
// 真机事故：面板有中英切换，但缺依赖弹窗给 Harness Agent 的安装指令和弹窗外壳全是中文，
// 海外用户切到 EN 仍拿到半中半英；且中文指令复制粘贴到某些 Agent 输入框后按 GBK 解，
// 整段变乱码。修复：指令按 localeId 返回 zh/en 两版（英文版纯 ASCII），外壳文案走 tr()。
//
// 本套件用 DOM 桩加载真实 client.js，断言：
//   1) 中文面板 → 指令中文、无写死版本、URL 指向 releases/latest；
//   2) 英文面板 → 指令纯 ASCII（杜绝乱码）、措辞与中文版对齐；
//   3) 弹窗外壳（标题 / 提示 / 按钮 / 底部链接）英文模式下不得残留中文；
//   4) 两版都保留私有路径与 --version 这两条硬约束。

import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { CLOUDFLARED_RELEASE } from '../src/cloudflared-install.mjs';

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

/** 加载面板并模拟 summary.tunnel.executable='missing' → 点远程主按钮 → 缺依赖弹窗。 */
function makeHarness(locale) {
  const body = makeEl('body');
  const documentStub = {
    body, head: makeEl('head'), documentElement: makeEl('html'),
    createElement: (t) => makeEl(t),
    getElementById: (id) => queryTree(body, '#' + id)[0] || null,
    addEventListener() {}, removeEventListener() {},
    execCommand: () => true,
    querySelector(sel) { return queryTree(body, sel)[0] || null; },
  };
  const fetchStub = async (url) => {
    const u = String(url);
    if (u.includes('/health')) return { ok: true, json: async () => ({ ok: true }) };
    if (u.includes('/summary')) {
      return { ok: true, json: async () => ({
        ok: true, version: '0.5.2',
        tunnel: { executable: 'missing', state: 'stopped', mode: 'quick' },
      }) };
    }
    if (u.includes('/mobile/v1/plugin/latest')) {
      return { ok: true, json: async () => ({ ok: false, latest: null, attempts: [] }) };
    }
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const sandbox = {
    window: { matchMedia: () => ({ matches: false }), __ModuleLoader__: { load(mod) { captured.mod = mod; } } },
    document: documentStub,
    navigator: { language: locale, clipboard: { writeText: async () => {} } },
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
  return { mod, ctx, body, getTrigger: () => registeredEl, setFooter: () => footerRender?.({ wide: true }) };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function openInstallDialog(locale) {
  const h = makeHarness(locale);
  h.mod.apply(h.ctx);
  await sleep(200);
  h.setFooter();
  h.getTrigger()?.click();
  await sleep(80);
  queryTree(h.body, '#dsh-mios-remote-main')[0]?.click();
  await sleep(120);
  return h;
}

console.log('\n▶ cloudflared 安装指令：跟随面板语言、无写死版本\n');

// 1. 中文面板：指令中文，版本跟随 latest
{
  const h = await openInstallDialog('zh-CN');
  const ta = queryTree(h.body, '.modal-prompt')[0];
  const text = ta?.value || '';
  check('中文面板弹出安装指令框', !!ta);
  check('中文指令含中文标题', /请在这台电脑安装 cloudflared/.test(text), text.slice(0, 80));
  check('指令 URL 指向 releases/latest（不再写死 tag）',
    text.includes('https://github.com/cloudflare/cloudflared/releases/latest'), text.slice(0, 200));
  check('指令不含写死版本号', !text.includes(CLOUDFLARED_RELEASE));
  check('指令保留私有路径约束', text.includes('.dsh/mobile-access/components/cloudflared/<VERSION>'));
  check('指令保留 --version 校验', text.includes('--version'));
  check('指令要求按系统架构选包、排除 msi/pkg', /系统和架构/.test(text) && /msi\/pkg/.test(text));
}

// 2. 英文面板：指令纯 ASCII，杜绝复制粘贴乱码
{
  const h = await openInstallDialog('en-US');
  const ta = queryTree(h.body, '.modal-prompt')[0];
  const text = ta?.value || '';
  check('英文面板弹出安装指令框', !!ta);
  check('英文指令以英文标题开头', /^Install cloudflared on this computer/.test(text), text.slice(0, 80));
  check('英文指令纯 ASCII（无中文 → 粘贴不会乱码）',
    /^[\x00-\x7F]*$/.test(text), text.replace(/[^\x00-\x7F]/g, (c) => `<${c.codePointAt(0).toString(16)}>`).slice(0, 200));
  check('英文指令 URL 同样指向 releases/latest',
    text.includes('https://github.com/cloudflare/cloudflared/releases/latest'));
  check('英文指令不含写死版本号', !/\d{4}\.\d{1,2}\.\d{1,2}/.test(text));
  check('英文指令保留私有路径与 --version',
    text.includes('.dsh/mobile-access/components/cloudflared/<VERSION>') && text.includes('--version'));
  check('英文指令要求按 OS/arch 选包、排除 msi/pkg', /OS\/arch/.test(text) && /no msi\/pkg installers/.test(text));

  // 外壳文案：英文模式下不得残留中文
  const texts = allTexts(h.body).join(' | ');
  check('外壳标题已英化', texts.includes('Install cloudflared'), texts.slice(0, 160));
  check('外壳按钮「我装好了，继续」已英化', texts.includes('I installed it, continue'));
  check('外壳复制按钮已英化（真机截图曾抓到「⧉ 复制」残留）', texts.includes('⧉ Copy'), texts.slice(0, 240));
  const modalTexts = allTexts(queryTree(h.body, '.dsh-mios-modal')[0] || makeEl()).join(' ');
  check('英文弹窗内无任何中文残留', !/[\u4e00-\u9fa5]/.test(modalTexts), modalTexts.slice(0, 240));
  check('外壳提示语已英化', /Copy the command below/.test(texts));
  check('外壳无「需要安装 cloudflared」中文残留', !texts.includes('需要安装 cloudflared'));
  check('外壳无「发给 Harness Agent 的安装指令」中文残留', !texts.includes('发给 Harness Agent'));
}

console.log(`\n结果：${pass} 通过 / ${failures.length} 失败\n`);
if (failures.length) process.exit(1);
