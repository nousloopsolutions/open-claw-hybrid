import * as fs from 'fs';
import * as path from 'path';
import { ChatMessage, SessionMeta } from '../shared/protocol';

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
    return path.join(this.dir, `${id}.json`);
  }

  async create(): Promise<SessionMeta> {
    await this.ensureDir();
    const meta: SessionFile = {
      id: `s_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      title: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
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
      try {
        const raw = await fs.promises.readFile(path.join(this.dir, f), 'utf8');
        metas.push(this.toMeta(JSON.parse(raw) as SessionFile));
      } catch {}
    }
    return metas.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async load(id: string): Promise<{ meta: SessionMeta; messages: ChatMessage[] } | null> {
    try {
      const raw = await fs.promises.readFile(this.file(id), 'utf8');
      const data = JSON.parse(raw) as SessionFile;
      if (!Array.isArray(data.messages)) throw new Error('corrupt session');
      return { meta: this.toMeta(data), messages: data.messages };
    } catch {
      return null;
    }
  }

  async saveMessages(id: string, messages: ChatMessage[], title?: string): Promise<SessionMeta | null> {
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
