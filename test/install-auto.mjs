// test/install-auto.mjs — B+ 静默下载：面板自动准备流程 + 网关启动预热门控（0.6.0）
//
// 覆盖：
//   1) autoDownload=true 且组件缺失 → 点「开启远程」走后台下载（POST install-cloudflared），
//      弹窗显示真实进度，完成后自动继续 tunnel/start 出码，一上来不再弹 Agent 指令框；
//   2) 全部源失败 → 自动回退 Agent 指令弹窗，并提供「重试自动下载」出口；
//   3) autoDownload=false → 保持旧流程（弹 Agent 指令弹窗，不触发下载）；
//   4) 面板小字展示「远程组件准备中 N%」且主按钮禁用防重复点击；
//   5) 网关启动预热：autoDownload=true 且缺失才启动，false 或缺组件已找到时不启动。

import { readFileSync, mkdtempSync, existsSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
  startInstall, installStatus, resetInstallJobForTest,
} from '../src/cloudflared-install-job.mjs';
import { sha256Hex } from '../src/cloudflared-install.mjs';

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 极简 DOM 桩（与 install-continue.mjs 同款） ----------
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

function makeHarness({ autoDownload = true, installPoll = [], hosted = true } = {}) {
  const body = makeEl('body');
  const documentStub = {
    body, head: makeEl('head'), documentElement: makeEl('html'),
    createElement: (t) => makeEl(t),
    getElementById: (id) => queryTree(body, '#' + id)[0] || null,
    addEventListener() {}, removeEventListener() {},
    execCommand: () => true,
    querySelector(sel) { return queryTree(body, sel)[0] || null; },
  };
  const fetchCalls = [];
  let captured = null;
  const tunnel = {
    executable: 'missing', state: 'stopped', dnsOk: true, provisioned: false,
    autoDownload, install: { state: 'idle' },
    ...(hosted ? { hostedConfigured: true, provisionerKind: 'hosted' } : {}),
  };
  let pollIndex = 0;

  const sandbox = {
    window: { matchMedia: () => ({ matches: false }), __ModuleLoader__: { load(mod) { captured = mod; } } },
    document: documentStub,
    navigator: { clipboard: { writeText: async () => {} } },
    console: { log() {}, warn() {}, error() {}, debug() {} },
    setTimeout, clearTimeout,
    setInterval: () => 0, clearInterval: () => {},
    AbortController, AbortSignal,
    fetch: async (url, opts) => {
      const u = String(url);
      const method = opts?.method || 'GET';
      fetchCalls.push({ url: u, method, body: opts?.body });
      if (u.includes('/health')) return { ok: true, json: async () => ({ ok: true }) };
      if (u.includes('/mobile/v1/desktop/summary')) {
        return { ok: true, json: async () => ({ ok: true, version: '0.6.0', tunnel: { ...tunnel } }) };
      }
      if (u.includes('/mobile/v1/tunnel/install-cloudflared/cancel')) {
        return { ok: true, json: async () => ({ ok: true, canceled: true, state: 'canceled' }) };
      }
      if (u.includes('/mobile/v1/tunnel/install-cloudflared')) {
        if (method === 'POST') {
          return {
            ok: true,
            json: async () => ({ started: true, jobId: 'install-test', state: 'downloading', percent: 0, source: 'npmmirror' }),
          };
        }
        // GET 轮询：按脚本吐状态
        const next = installPoll[pollIndex] || installPoll[installPoll.length - 1] || { state: 'done', percent: 100 };
        if (pollIndex < installPoll.length - 1) pollIndex += 1;
        tunnel.install = { ...next };
        if (next.state === 'done') tunnel.executable = 'found';
        return { ok: true, json: async () => ({ ok: true, jobId: 'install-test', ...next }) };
      }
      if (u.includes('tunnel/start')) {
        tunnel.state = 'running';
        return { ok: true, json: async () => ({ ok: true, state: 'running', url: 'https://example.trycloudflare.com' }) };
      }
      return { ok: true, json: async () => ({ ok: true, code: 'PAIR123', url: 'https://example' }) };
    },
    crypto: { randomUUID: () => '11111111-2222-3333-4444-000000000001' },
    localStorage: (() => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; })(),
    getComputedStyle: () => ({ backgroundColor: 'rgb(20,20,20)' }),
    require: (id) => id === 'react' ? {
      createElement: (tag, props, ...kids) => {
        const el = makeEl(tag);
        for (const [k, v] of Object.entries(props || {})) {
          if (k === 'onClick') el.addEventListener('click', v);
          else if (k === 'className') el.className = v;
          else if (k === 'style') el.style = { ...el.style, ...v };
          else el[k] = v;
        }
        for (const kid of kids) if (kid && kid.tagName) el.append(kid);
        return el;
      },
    } : {},
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), sandbox);
  const mod = captured.factory(sandbox.require);

  let footerRender = null;
  let registeredEl = null;
  const ctx = {
    get: () => null,
    slots: {
      inject: (name, fn) => { footerRender = fn; return () => {}; },
      register: (cfg, renderFn) => { registeredEl = typeof renderFn === 'function' ? renderFn({ wide: true }) : null; return { dispose() {} }; },
    },
  };
  return {
    mod, ctx, body, documentStub, fetchCalls, tunnel,
    getTrigger: () => registeredEl,
    setFooter: () => footerRender?.({ wide: true }),
    action: (label) => (queryTree(body, '.modal-actions')[0]?.children || []).find((b) => (b._text || '').includes(label)),
    promptEl: () => queryTree(body, '.modal-prompt')[0] || null,
  };
}

async function openPanelAndClick(h) {
  h.mod.apply(h.ctx);
  await sleep(180);
  h.setFooter();
  h.getTrigger()?.click();
  await sleep(60);
  h.documentStub.getElementById('dsh-mios-remote-main')?.click();
}

console.log('\nB+ 静默下载：面板自动准备流程 + 网关预热门控\n');

// 1. autoDownload=true：点开启远程 → 自动下载（含进度）→ 完成后自动出码
{
  const h = makeHarness({
    autoDownload: true,
    installPoll: [
      { state: 'downloading', percent: 40, source: 'npmmirror' },
      { state: 'done', percent: 100, source: 'npmmirror' },
    ],
  });
  await openPanelAndClick(h);
  const postInstall = h.fetchCalls.find((c) => c.url.includes('/mobile/v1/tunnel/install-cloudflared') && c.method === 'POST');
  check('点开启远程触发 POST install-cloudflared（静默下载）', !!postInstall);
  check('一上来不再弹 Agent 指令框', !h.promptEl() && !allTexts(h.body).some((t) => t.includes('发给 Harness Agent 的安装指令')));
  await sleep(200);
  check('弹出「正在准备远程组件」进度弹窗', allTexts(h.body).some((t) => t.includes('正在准备远程组件')));
  check('进度弹窗走国内 npm 加速通道说明', allTexts(h.body).some((t) => t.includes('国内 npm 加速通道')));
  // 等第一次轮询（600ms）
  await sleep(650);
  const textsAt40 = allTexts(h.body).join(' | ');
  check('进度条显示真实下载百分比 40%', /已下载 40%/.test(textsAt40), textsAt40.slice(0, 200));
  // 等第二次轮询完成 → 自动 probe → 自动 tunnel/start → 出码
  await sleep(900);
  check('下载完成后自动继续开启远程（tunnel/start）',
    h.fetchCalls.some((c) => c.url.includes('tunnel/start') && c.method === 'POST'));
  check('自动继续后生成配对码', h.fetchCalls.some((c) => c.url.includes('/pairing/code') && c.method === 'POST'));
  check('完成后进度弹窗已关闭', !allTexts(h.body).some((t) => t.includes('正在准备远程组件')));
}

// 2. 自动下载全部源失败 → 回退 Agent 指令弹窗 + 提供重试自动下载
{
  const h = makeHarness({
    autoDownload: true,
    installPoll: [{ state: 'failed', percent: 0, error: { code: 'ALL_SOURCES_FAILED', message: '模拟：所有源均失败' } }],
  });
  await openPanelAndClick(h);
  await sleep(800);
  check('失败后回退到 Agent 指令弹窗', allTexts(h.body).some((t) => t.includes('需要安装 cloudflared')) && !!h.promptEl());
  check('失败原因如实展示', allTexts(h.body).some((t) => t.includes('模拟：所有源均失败')));
  check('兜底弹窗保留「我装好了，继续」', !!h.action('我装好了，继续'));
  check('兜底弹窗提供「重试自动下载」出口', !!h.action('重试自动下载'));
}

// 3. autoDownload=false：保持旧流程（弹 Agent 指令弹窗，不触下载）
{
  const h = makeHarness({ autoDownload: false });
  await openPanelAndClick(h);
  await sleep(120);
  check('关闭静默下载时仍弹 Agent 指令弹窗', allTexts(h.body).some((t) => t.includes('需要安装 cloudflared')) && !!h.promptEl());
  check('关闭静默下载时不调用 install-cloudflared',
    !h.fetchCalls.some((c) => c.url.includes('install-cloudflared')));
}

// 4. 面板小字进度 + 主按钮防重复点击
{
  const h = makeHarness({ autoDownload: true });
  h.tunnel.install = { state: 'downloading', percent: 68, source: 'npmmirror' };
  h.mod.apply(h.ctx);
  await sleep(200);
  h.setFooter();
  h.getTrigger()?.click();
  await sleep(80);
  const texts = allTexts(h.body).join(' | ');
  check('面板小字显示「远程组件准备中 68%」', texts.includes('远程组件准备中 68%'), texts.slice(0, 240));
  const btn = h.documentStub.getElementById('dsh-mios-remote-main');
  check('下载中主按钮禁用（防重复点击）', btn?.disabled === true);
  check('主按钮文案显示进度', (btn?._text || '').includes('远程组件准备中 68%'), btn?._text || '');
}

// ---------- 网关启动预热门控 ----------
function fakeAssetAndSource(payload) {
  const asset = {
    file: 'fake', size: payload.length, sha256: '', bin: 'cloudflared.exe',
    archive: null, magic: 'pe', binSize: payload.length,
    url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.11.1/fake', sources: [],
  };
  const sources = [{
    id: 'npmmirror', kind: 'npm', url: 'https://registry.npmmirror.com/fake/-/fake-2026.11.1.tgz',
    size: payload.length, sha256: sha256Hex(payload),
  }];
  return { asset, sources };
}
const okFetch = (buf) => async () => ({
  ok: true, status: 200,
  headers: { get: (k) => (k.toLowerCase() === 'content-length' ? String(buf.length) : null) },
  arrayBuffer: async () => buf,
});

{
  const { createGateway } = await import('../src/server.mjs');
  const { createMockHost } = await import('../src/adapter/mock-host.mjs');
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'cf-prewarm-'));
  const payload = Buffer.alloc(4096, 0x5a);
  payload.write('MZ', 0, 'latin1');
  const { asset, sources } = fakeAssetAndSource(payload);
  const installOptions = (destDir) => ({
    destDir, platform: 'win32', arch: 'x64', asset, sources,
    fetchImpl: okFetch(payload), backoffMs: [0], sleepImpl: async () => {},
  });

  // 5a. autoDownload=true 且缺失 → 启动后自动预热装好
  resetInstallJobForTest();
  const destOn = path.join(tmp, 'on');
  const gwOn = await createGateway({
    host: createMockHost(), port: 3407, dev: true, log: () => {},
    tunnelExecutable: path.join(tmp, 'missing-cloudflared'),
    tunnelAutoDownload: true, tunnelPrewarmDelayMs: 30,
    tunnelInstallOptions: installOptions(destOn),
  });
  await gwOn.start();
  await sleep(220);
  check('预热开启：启动后自动下载完成', installStatus().state === 'done', installStatus().state);
  check('预热开启：组件落到私有目录', existsSync(path.join(destOn, 'cloudflared.exe')));
  await gwOn.stop();

  // 5b. autoDownload=false → 不预热
  resetInstallJobForTest();
  const destOff = path.join(tmp, 'off');
  const gwOff = await createGateway({
    host: createMockHost(), port: 3408, dev: true, log: () => {},
    tunnelExecutable: path.join(tmp, 'missing-cloudflared'),
    tunnelAutoDownload: false, tunnelPrewarmDelayMs: 30,
    tunnelInstallOptions: installOptions(destOff),
  });
  await gwOff.start();
  await sleep(180);
  check('预热关闭：不启动下载任务', installStatus().state === 'idle', installStatus().state);
  check('预热关闭：不落任何文件', !existsSync(path.join(destOff, 'cloudflared.exe')));
  await gwOff.stop();

  // 5c. 组件已存在 → 不预热（幂等）
  resetInstallJobForTest();
  const destFound = path.join(tmp, 'found');
  const dummyBin = path.join(tmp, 'cloudflared-found.exe');
  writeFileSync(dummyBin, 'MZ', { mode: 0o700 });
  const gwFound = await createGateway({
    host: createMockHost(), port: 3409, dev: true, log: () => {},
    tunnelExecutable: dummyBin,
    tunnelAutoDownload: true, tunnelPrewarmDelayMs: 30,
    tunnelInstallOptions: installOptions(destFound),
  });
  await gwFound.start();
  await sleep(180);
  check('组件已找到：不启动预热下载', installStatus().state === 'idle', installStatus().state);
  await gwFound.stop();
  resetInstallJobForTest();
}

console.log(`\n结果：${pass} 通过 / ${failures.length} 失败\n`);
if (failures.length) process.exit(1);
