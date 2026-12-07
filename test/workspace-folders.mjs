// test/workspace-folders.mjs — 工作区目录浏览器（2026-12-07）。
//
// 锁住三件真会出事的事：
//   1) 路径越界 / 相对路径 / 符号链接外指不能把电脑上的任意目录透给手机；
//   2) 只列目录、跳过隐藏项、200 条截断；
//   3) 新建文件夹幂等：同名目录拿回 created:false，同名文件必须报错。

import { mkdtemp, mkdir, writeFile, symlink, rm, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createWorkspaceFolders } from '../src/workspace-folders.mjs';
import { createRestRouter } from '../src/rest.mjs';

let pass = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { failures.push({ name, detail }); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const codeOf = async (fn) => { try { await fn(); return null; } catch (e) { return e.code ?? e.message; } };

// macOS 的 /var 是 /private/var 的链接：测试也用真实路径，免得断言比的是两种写法。
const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'dsh-ws-home-')));
const outside = await realpath(await mkdtemp(path.join(os.tmpdir(), 'dsh-ws-outside-')));
try {
  await mkdir(path.join(home, 'alpha'), { recursive: true });
  await mkdir(path.join(home, 'gamma'), { recursive: true });
  await mkdir(path.join(home, 'delta'), { recursive: true });
  await mkdir(path.join(home, 'beta', 'inner'), { recursive: true });
  await mkdir(path.join(home, '.hidden'), { recursive: true });
  await writeFile(path.join(home, 'readme.txt'), 'x');
  await mkdir(path.join(outside, 'secret'), { recursive: true });
  await symlink(outside, path.join(home, 'linkout'));

  const { listFolders, createFolder } = createWorkspaceFolders({ homeDir: home, maxEntries: 2 });

  console.log('\n▶ 目录列举：只读、只列目录、越界不透出\n');
  {
    const root = await listFolders();
    check('不传 path 从主目录开始', root.path === home && root.home === home && root.parent === null);
    const names = root.entries.map((e) => e.name);
    check('只列目录，不列文件', names.includes('alpha') && names.includes('beta') && !names.includes('readme.txt'));
    check('跳过隐藏目录', !names.includes('.hidden'));
    check('符号链接指向主目录外时跳过', !names.includes('linkout'));
    check('超过上限置 truncated', root.truncated === true && root.entries.length === 2, JSON.stringify(names));
    check('返回绝对路径，可直接登记成工作区',
      root.entries.every((e) => path.isAbsolute(e.path) && e.path.startsWith(home + path.sep)));

    const inner = await listFolders(path.join(home, 'beta'));
    check('返回上一级由主机算好', inner.parent === home, JSON.stringify(inner.parent));
    check('子目录里能看到 inner', inner.entries.some((e) => e.name === 'inner'));
  }

  console.log('\n▶ 路径校验：4400，不可重试\n');
  {
    check('相对路径 4400', await codeOf(() => listFolders('etc/hosts')) === 4400);
    check('越界绝对路径 4400', await codeOf(() => listFolders(outside)) === 4400);
    check('指向外部符号链接 4400', await codeOf(() => listFolders(path.join(home, 'linkout'))) === 4400);
    check('不存在的目录 4400', await codeOf(() => listFolders(path.join(home, 'nope'))) === 4400);
    check('指向文件的路径 4400',
      await codeOf(() => listFolders(path.join(home, 'readme.txt'))) === 4400);
  }

  console.log('\n▶ 新建文件夹：幂等 + 名字校验\n');
  {
    const created = await createFolder(path.join(home, 'alpha'), 'reports');
    check('新建成功并回绝对路径', created.created === true && created.path === path.join(home, 'alpha', 'reports'));
    const again = await createFolder(path.join(home, 'alpha'), 'reports');
    check('同名目录幂等：created=false', again.created === false && again.path === created.path);
    check('空名字 4400', await codeOf(() => createFolder(home, '   ')) === 4400);
    check('带路径分隔符 4400', await codeOf(() => createFolder(home, '../escape')) === 4400);
    check('父目录越界 4400', await codeOf(() => createFolder(outside, 'x')) === 4400);
    await writeFile(path.join(home, 'clash'), 'x');
    check('同名文件 4400', await codeOf(() => createFolder(home, 'clash')) === 4400);
  }

  console.log('\n▶ REST 路由：GET 列举 / POST 新建\n');
  {
    const router = createRestRouter({
      core: { idempotent: async (_key, fn) => fn() },
      pairing: { verify: () => ({ deviceId: 'dev-test' }) },
      host: {},
      config: {},
      workspaceFolders: createWorkspaceFolders({ homeDir: home, maxEntries: 2 }),
    });
    const call = async (method, url, body) => {
      const req = {
        method, url, socket: { remoteAddress: '127.0.0.1' },
        headers: { authorization: 'Bearer test-token', ...(body ? { 'content-type': 'application/json' } : {}) },
        on(event, cb) {
          if (event === 'data' && body) setImmediate(() => cb(Buffer.from(body)));
          if (event === 'end') setImmediate(() => cb());
          return this;
        },
        destroy() {},
      };
      let status = 0;
      let payload = '';
      const res = {
        writeHead(s) { status = s; },
        end(text) { payload = String(text || ''); },
      };
      await router(req, res);
      return { status, json: payload ? JSON.parse(payload) : null };
    };
    // 路由用的是插件默认主目录（真机就是用户 home），这里只断言形状，不拿临时目录比。
    const listed = await call('GET', '/mobile/v1/workspaces/folders');
    check('GET 无 path → 从用户主目录开始',
      listed.status === 200 && path.isAbsolute(listed.json?.path) && Array.isArray(listed.json.entries),
      JSON.stringify(listed.json));
    const filtered = await call('GET', `/mobile/v1/workspaces/folders?path=${encodeURIComponent(path.join(home, 'alpha'))}`);
    check('GET 带 path → 返回指定目录',
      filtered.status === 200 && filtered.json.path === path.join(home, 'alpha'), JSON.stringify(filtered.json));
    const rejected = await call('GET', `/mobile/v1/workspaces/folders?path=${encodeURIComponent(outside)}`);
    check('GET 越界 → 400 且 reason',
      rejected.status === 400 && rejected.json.error?.reason === 'PATH_OUTSIDE_HOME',
      JSON.stringify(rejected.json));
    const made = await call('POST', '/mobile/v1/workspaces/folders',
      JSON.stringify({ parent: path.join(home, 'beta'), name: 'from-rest', submissionId: 'sub-1' }));
    check('POST 新建 → 201', made.status === 201 && made.json.created === true, JSON.stringify(made.json));
    const denial = await call('POST', '/mobile/v1/workspaces/folders',
      JSON.stringify({ parent: home, name: '../bad', submissionId: 'sub-2' }));
    check('POST 非法名字 → 400',
      denial.status === 400 && denial.json.error?.reason === 'FOLDER_NAME_INVALID',
      JSON.stringify(denial.json));
  }
} finally {
  await rm(home, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
}

console.log(`\n工作区目录浏览器：${pass} 通过 / ${failures.length} 失败`);
if (failures.length) {
  for (const f of failures) console.error(`  ✗ ${f.name} ${f.detail}`);
  process.exitCode = 1;
}
