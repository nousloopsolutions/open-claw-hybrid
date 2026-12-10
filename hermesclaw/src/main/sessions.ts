import * as fs from 'fs';
import * as path from 'path';
import { ChatMessage, SessionMeta } from '../shared/protocol';

const SESSION_ID_RE = /^s_\d+_[a-z0-9]+$/;

export function isValidSessionId(id: string): boolean {
  return typeof id === 'string' && SESSION_ID_RE.test(id);
}

interface SessionFile {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
}

export class SessionStore {
  constructor(private dir: string) {}

  async ensureDir(): Promise<void> {
    await fs.promises.mkdir(this.dir, { recursive: true });
  }

  private file(id: string): string {
    if (!isValidSessionId(id)) {
      throw new Error('Invalid session id');
    }
    const base = path.resolve(this.dir);
    const prefix = base.endsWith(path.sep) ? base : base + path.sep;
    const target = path.resolve(base, `${id}.json`);
    if (!target.startsWith(prefix)) {
      throw new Error('Session path escapes store directory');
    }
    return target;
  }

  async create(): Promise<SessionMeta> {
    await this.ensureDir();
    const now = Date.now();
    const suffix = Math.random().toString(36).slice(2, 8) || '0';
    const meta: SessionFile = {
      id: `s_${now}_${suffix}`,
      title: '',
      createdAt: now,
      updatedAt: now,
      messages: [],
    };
    await fs.promises.writeFile(this.file(meta.id), JSON.stringify(meta), 'utf8');
    return this.toMeta(meta);
  }

  async list(): Promise<SessionMeta[]> {
    await this.ensureDir();
    const files = await fs.promises.readdir(this.dir).catch(() => []);
    const metas: SessionMeta[] = [];
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      const id = f.slice(0, -5);
      if (!isValidSessionId(id)) continue;
      try {
        const raw = await fs.promises.readFile(this.file(id), 'utf8');
        const data = JSON.parse(raw) as SessionFile;
        if (!Array.isArray(data.messages)) continue;
        if (data.id !== id) continue;
        metas.push(this.toMeta(data));
      } catch {}
    }
    return metas.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async load(id: string): Promise<{ meta: SessionMeta; messages: ChatMessage[] } | null> {
    if (!isValidSessionId(id)) return null;
    try {
      const raw = await fs.promises.readFile(this.file(id), 'utf8');
      const data = JSON.parse(raw) as SessionFile;
      if (!Array.isArray(data.messages)) throw new Error('corrupt session');
      if (data.id !== undefined && data.id !== id) throw new Error('corrupt session');
      return { meta: this.toMeta({ ...data, id }), messages: data.messages };
    } catch {
      return null;
    }
  }

  async saveMessages(id: string, messages: ChatMessage[], title?: string): Promise<SessionMeta | null> {
    if (!isValidSessionId(id)) return null;
    const existing = await this.load(id);
    if (!existing) return null;
    const data: SessionFile = {
      id,
      title: title !== undefined ? title : existing.meta.title,
      createdAt: existing.meta.createdAt,
      updatedAt: Date.now(),
      messages,
    };
    await fs.promises.writeFile(this.file(id), JSON.stringify(data), 'utf8');
    return this.toMeta(data);
  }

  private toMeta(d: SessionFile): SessionMeta {
    return {
      id: d.id,
      title: d.title || 'New session',
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
      messageCount: d.messages.length,
    };
  }
}
