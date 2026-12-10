import * as fs from 'fs';
import * as path from 'path';

const SKIP_DIRS = new Set(['node_modules', '.git', '$RECYCLE.BIN', 'System Volume Information', 'Windows', 'AppData']);
const MAX_SYMLINK_HOPS = 32;

export interface FileAccessOptions {
  workspaceRoot?: string;
  allowOutsideWorkspace?: boolean;
}

export interface ResolvedWorkspacePath {
  requestedPath: string;
  resolvedPath: string;
  workspaceRoot: string;
  withinWorkspace: boolean;
  hasDotDot: boolean;
}

async function resolveRealPathWithMissingSuffix(inputPath: string, hops = 0): Promise<string> {
  const abs = path.resolve(inputPath);
  try {
    return await fs.promises.realpath(abs);
  } catch {
    let cur = abs;
    const tail: string[] = [];
    while (true) {
      const lst = await fs.promises.lstat(cur).catch(() => null);
      if (lst) {
        if (lst.isSymbolicLink()) {
          if (hops >= MAX_SYMLINK_HOPS) {
            throw new Error(`Too many symbolic links resolving path: ${inputPath}`);
          }
          const linkTarget = await fs.promises.readlink(cur);
          const nextBase = path.isAbsolute(linkTarget)
            ? linkTarget
            : path.resolve(path.dirname(cur), linkTarget);
          const nextPath = tail.length ? path.join(nextBase, ...tail) : nextBase;
          return resolveRealPathWithMissingSuffix(nextPath, hops + 1);
        }
        const realCur = await fs.promises.realpath(cur);
        return tail.length ? path.join(realCur, ...tail) : realCur;
      }
      const parent = path.dirname(cur);
      if (parent === cur) {
        return abs;
      }
      tail.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

function isPathInsideRoot(resolvedTarget: string, resolvedRoot: string): boolean {
  const normRoot = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
  const normTarget = process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget;
  const rel = path.relative(normRoot, normTarget);
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) && !/^\.\.(?:[\\/]|$)/.test(rel);
}

export async function inspectWorkspacePath(
  targetPath: string,
  workspaceRoot = process.cwd()
): Promise<ResolvedWorkspacePath> {
  if (typeof targetPath !== 'string' || targetPath.trim() === '') {
    throw new Error('Invalid path: path must be a non-empty string');
  }
  if (targetPath.includes('\0')) {
    throw new Error('Invalid path: null byte not allowed');
  }
  if (typeof workspaceRoot !== 'string' || workspaceRoot.trim() === '' || workspaceRoot.includes('\0')) {
    throw new Error('Invalid workspaceRoot');
  }

  const hasDotDot = targetPath.split(/[\\/]+/).includes('..');
  const realRoot = await resolveRealPathWithMissingSuffix(path.resolve(workspaceRoot));
  const candidate = path.isAbsolute(targetPath) ? targetPath : path.resolve(realRoot, targetPath);
  const resolvedPath = await resolveRealPathWithMissingSuffix(candidate);
  const withinWorkspace = !hasDotDot && isPathInsideRoot(resolvedPath, realRoot);

  return {
    requestedPath: targetPath,
    resolvedPath,
    workspaceRoot: realRoot,
    withinWorkspace,
    hasDotDot,
  };
}

export async function assertWorkspaceReadAllowed(
  targetPath: string,
  opts: FileAccessOptions = {}
): Promise<ResolvedWorkspacePath> {
  const info = await inspectWorkspacePath(targetPath, opts.workspaceRoot);
  if (!info.withinWorkspace && opts.allowOutsideWorkspace !== true) {
    const reason = info.hasDotDot
      ? `path traversal ('..') is not allowed without explicit approval (${targetPath})`
      : `path '${info.resolvedPath}' is outside workspace root '${info.workspaceRoot}'`;
    throw new Error(`Access denied: ${reason}`);
  }
  return info;
}

export async function readFileExcerpt(
  p: string,
  maxBytes = 60000,
  opts: FileAccessOptions = {}
): Promise<string> {
  const info = await assertWorkspaceReadAllowed(p, opts);
  const target = info.resolvedPath;
  const stat = await fs.promises.stat(target).catch(() => null);
  if (!stat) throw new Error(`File not found: ${p}`);
  if (stat.isDirectory()) throw new Error(`${p} is a directory`);
  const fh = await fs.promises.open(target, 'r');
  try {
    const len = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, 0);
    const head = buf.subarray(0, Math.min(8000, len));
    if (head.includes(0)) return `[binary file] size=${stat.size} bytes`;
    let out = buf.toString('utf8');
    if (stat.size > maxBytes) out += `\n[truncated at ${maxBytes} of ${stat.size} bytes]`;
    return out || '[empty file]';
  } finally {
    await fh.close();
  }
}

export async function writeFileFull(p: string, content: string): Promise<string> {
  await fs.promises.mkdir(path.dirname(path.resolve(p)), { recursive: true });
  await fs.promises.writeFile(p, content, 'utf8');
  const stat = await fs.promises.stat(p);
  return `Wrote ${stat.size} bytes to ${p}`;
}

export interface DirEntry {
  name: string;
  type: 'dir' | 'file';
  size: number;
}

export async function listDir(
  p: string,
  limit = 500,
  opts: FileAccessOptions = {}
): Promise<DirEntry[]> {
  const info = await assertWorkspaceReadAllowed(p, opts);
  const targetDir = info.resolvedPath;
  const items = await fs.promises.readdir(targetDir, { withFileTypes: true }).catch(() => {
    throw new Error(`Cannot read directory: ${p}`);
  });
  const out: DirEntry[] = [];
  for (const it of items) {
    if (out.length >= limit) break;
    if (it.isFile()) {
      let size = 0;
      try {
        size = (await fs.promises.lstat(path.join(targetDir, it.name))).size;
      } catch {}
      out.push({ name: it.name, type: 'file', size });
    } else if (it.isDirectory()) {
      out.push({ name: `${it.name}/`, type: 'dir', size: 0 });
    }
  }
  out.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
  if (items.length > limit) out.push({ name: `[+${items.length - limit} more]`, type: 'file', size: 0 });
  return out;
}

function makeMatcher(query: string): (name: string) => boolean {
  const q = query.toLowerCase();
  return (name) => name.toLowerCase().includes(q);
}

export async function searchFiles(
  root: string,
  query: string,
  maxResults = 200,
  opts: FileAccessOptions = {}
): Promise<string[]> {
  const info = await assertWorkspaceReadAllowed(root, opts);
  const match = makeMatcher(query);
  const results: string[] = [];
  const queue: string[] = [info.resolvedPath];
  let visited = 0;
  while (queue.length && results.length < maxResults && visited < 5000) {
    const dir = queue.shift() as string;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      visited++;
      if (visited >= 5000 || results.length >= maxResults) break;
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) {
        if (opts.allowOutsideWorkspace !== true) {
          const linkInfo = await inspectWorkspacePath(full, info.workspaceRoot).catch(() => null);
          if (!linkInfo || !linkInfo.withinWorkspace) continue;
        }
        if (match(e.name)) results.push(full);
        continue;
      }
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) queue.push(full);
        continue;
      }
      if (match(e.name)) results.push(full);
    }
  }
  return results;
}
