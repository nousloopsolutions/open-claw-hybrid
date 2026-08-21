import * as fs from 'fs';
import * as path from 'path';

const SKIP_DIRS = new Set(['node_modules', '.git', '$RECYCLE.BIN', 'System Volume Information', 'Windows', 'AppData']);

export async function readFileExcerpt(p: string, maxBytes = 60000): Promise<string> {
  const stat = await fs.promises.stat(p).catch(() => null);
  if (!stat) throw new Error(`File not found: ${p}`);
  if (stat.isDirectory()) throw new Error(`${p} is a directory`);
  const fh = await fs.promises.open(p, 'r');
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

export async function listDir(p: string, limit = 500): Promise<DirEntry[]> {
  const items = await fs.promises.readdir(p, { withFileTypes: true }).catch(() => {
    throw new Error(`Cannot read directory: ${p}`);
  });
  const out: DirEntry[] = [];
  for (const it of items) {
    if (out.length >= limit) break;
    if (it.isFile()) {
      let size = 0;
      try {
        size = (await fs.promises.stat(path.join(p, it.name))).size;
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

export async function searchFiles(root: string, query: string, maxResults = 200): Promise<string[]> {
  const match = makeMatcher(query);
  const results: string[] = [];
  const queue: string[] = [root];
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
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) queue.push(full);
        continue;
      }
      if (match(e.name)) results.push(full);
    }
  }
  return results;
}
