// workspace-folders.mjs — 工作区目录浏览器的主机侧实现（2026-12-07）。
//
// 对应桌面端输入框「+ → 文件夹…」：手机要能**逐级浏览电脑上的目录**，
// 必要时还能就地新建一个文件夹，再把选中的目录登记成工作区。
//
// 约定（与 Hermes 移动伴侣的 workspace.list 同级）：
//   · 只认绝对路径，且解析后仍在当前用户主目录以内；
//   · 只列目录，不列文件；`.` 开头的目录一律不出现；
//   · 符号链接要 realpath 复核，指向主目录外的直接跳过；
//   · 单层最多 200 条，超出给 truncated，前端如实说明；
//   · 新建文件夹只能建在主目录内的现有目录下，名字不许带路径分隔符。
//
// 这里直接读本机文件系统（插件就跑在电脑上），不绕宿主 RPC：
// 宿主 workspaceController 只登记「已存在的目录」，没有列目录/建目录的方法。

import { promises as fs, realpathSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fail } from './protocol.mjs';

const MAX_ENTRIES = 200;
const MAX_NAME = 100;

export function createWorkspaceFolders({ homeDir = os.homedir(), maxEntries = MAX_ENTRIES } = {}) {
  // macOS 的 /var 是 /private/var 的符号链接：不先 realpath 根，
  // 后面拿 realpath 出来的子路径一比就会误判「越界」（本机实测踩过）。
  let root = path.resolve(homeDir);
  try { root = realpathSync(root); } catch { /* 目录还不存在时保留解析结果 */ }

  const insideHome = (target) => target === root || target.startsWith(root + path.sep);

  /** 把用户输入解析成主目录内的绝对路径；不合法一律 4400（改请求前重试没有意义）。 */
  function resolveInsideHome(input, field = 'path') {
    if (input === undefined || input === null || input === '') return root;
    if (typeof input !== 'string') {
      throw fail(4400, '目录路径必须是文字', { reason: 'PATH_NOT_STRING', detail: `${field}=${String(input)}` });
    }
    const trimmed = input.trim();
    if (!path.isAbsolute(trimmed)) {
      throw fail(4400, '目录路径要用电脑上的完整路径，例如 /Users/你/Documents/项目', {
        reason: 'PATH_NOT_ABSOLUTE', detail: `${field}=${trimmed}`,
      });
    }
    const resolved = path.resolve(trimmed);
    if (!insideHome(resolved)) {
      throw fail(4400, '只能浏览这台电脑当前用户主目录以内的文件夹', {
        reason: 'PATH_OUTSIDE_HOME', detail: `${field}=${trimmed}`,
      });
    }
    return resolved;
  }

  /** 解析真实路径：符号链接指向主目录外时视为越界，不为它开例外。 */
  async function realDirectory(input, field = 'path') {
    const resolved = resolveInsideHome(input, field);
    let real;
    try {
      real = await fs.realpath(resolved);
    } catch {
      throw fail(4400, '电脑端找不到这个目录，或没有权限读取', {
        reason: 'PATH_UNREADABLE', detail: `${field}=${resolved}`,
      });
    }
    if (!insideHome(real)) {
      throw fail(4400, '这个目录指向了主目录以外，不能在这里浏览', {
        reason: 'PATH_OUTSIDE_HOME', detail: `${field}=${input}`,
      });
    }
    let stat;
    try {
      stat = await fs.stat(real);
    } catch {
      throw fail(4400, '电脑端读不到这个目录', { reason: 'PATH_UNREADABLE', detail: `${field}=${input}` });
    }
    if (!stat.isDirectory()) {
      throw fail(4400, '这个路径不是文件夹', { reason: 'PATH_NOT_DIRECTORY', detail: `${field}=${input}` });
    }
    return real;
  }

  /** 列一页子目录。返回的路径全是 realpath 之后的绝对路径，手机可以直接登记成工作区。 */
  async function listFolders(targetPath) {
    const current = await realDirectory(targetPath);
    let dirents;
    try {
      dirents = await fs.readdir(current, { withFileTypes: true });
    } catch {
      throw fail(4400, '电脑端读不到这个文件夹里的内容', {
        reason: 'PATH_UNREADABLE', detail: `path=${current}`,
      });
    }
    const entries = [];
    let truncated = false;
    for (const entry of dirents) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(current, entry.name);
      let isDirectory = entry.isDirectory();
      // 符号链接：只有当目标仍是主目录内的目录时才展示，避免把外部路径透给手机。
      if (entry.isSymbolicLink()) {
        try {
          const real = await fs.realpath(full);
          const stat = await fs.stat(real);
          isDirectory = stat.isDirectory() && insideHome(real);
        } catch {
          isDirectory = false;
        }
      }
      if (!isDirectory) continue;
      if (entries.length >= maxEntries) { truncated = true; continue; }
      entries.push({ name: entry.name, path: full });
    }
    return {
      path: current,
      parent: current === root ? null : path.dirname(current),
      home: root,
      entries,
      truncated,
    };
  }

  /**
   * 在现有目录下新建文件夹。同名目录已存在时幂等返回（created: false）——
   * 与 workspace/create 的语义一致：重复点一下不该变成错误。
   */
  async function createFolder(parentPath, name) {
    const parent = await realDirectory(parentPath, 'parent');
    if (typeof name !== 'string' || !name.trim()) {
      throw fail(4400, '请填写新文件夹的名字', { reason: 'FOLDER_NAME_EMPTY' });
    }
    const clean = name.trim();
    if (clean === '.' || clean === '..' || clean.includes('/') || clean.includes('\\')
      || clean.includes('\0') || clean.length > MAX_NAME) {
      throw fail(4400, '文件夹名字不能包含 / 或 \\，也不能超过 100 个字', {
        reason: 'FOLDER_NAME_INVALID', detail: `name=${clean}`,
      });
    }
    const target = path.join(parent, clean);
    try {
      await fs.mkdir(target);
      return { path: target, created: true, parent };
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        throw fail(4400, '电脑端没能创建这个文件夹，请换个名字或位置再试', {
          reason: 'FOLDER_CREATE_FAILED', detail: `name=${clean}`,
        });
      }
    }
    // 同名已存在：只有它本来就是目录才算幂等成功，同名文件必须说清楚。
    const stat = await fs.stat(target).catch(() => null);
    if (!stat?.isDirectory()) {
      throw fail(4400, '这里已经有一个同名文件，请换个文件夹名字', {
        reason: 'FOLDER_NAME_CONFLICT', detail: `name=${clean}`,
      });
    }
    return { path: target, created: false, parent };
  }

  return { listFolders, createFolder, home: root };
}

const defaultFolders = createWorkspaceFolders();
export const listFolders = (targetPath) => defaultFolders.listFolders(targetPath);
export const createFolder = (parentPath, name) => defaultFolders.createFolder(parentPath, name);
