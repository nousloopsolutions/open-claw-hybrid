import * as path from 'path';
import { ToolDefinition, ToolResult } from '../../shared/protocol';
import { clipboardRead, clipboardWrite } from './clipboard';
import { listDir, readFileExcerpt, searchFiles, writeFileFull } from './files';
import { hotkey, mouseClick, mouseMove, pressKey, scroll, typeText } from './input';
import { formatShell, runCommand } from './shell';
import { captureScreenshot } from './screen';
import { closeWindow, focusWindow, listWindows } from './windows';

export interface ToolContext {
  screenshotDir: string;
  workspaceRoot?: string;
  allowOutsideWorkspace?: boolean;
  allowClipboardRead?: boolean;
}

type Handler = (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>;

function ok(output: string, imageBase64?: string): ToolResult {
  return { ok: true, output, imageBase64 };
}

function fail(err: unknown): ToolResult {
  return { ok: false, output: `ERROR: ${err instanceof Error ? err.message : String(err)}` };
}

function num(v: unknown): number | undefined {
  const n = typeof v === 'string' ? Number.parseFloat(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : undefined;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v);
}

const defs: ToolDefinition[] = [
  {
    name: 'shell',
    description:
      'Run a shell command. PowerShell on Windows, bash on Linux. Use for launching apps, system queries, installing things, anything CLI. Returns stdout/stderr and exit code.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The command to execute' },
        timeout_seconds: { type: 'number', description: 'Optional timeout in seconds (default 30, max 300)' },
      },
      required: ['command'],
    },
    danger: 'actuating',
  },
  {
    name: 'read_file',
    description: 'Read a text file from disk. Binary files are detected and not dumped.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' }, max_bytes: { type: 'number', description: 'Default 60000' } },
      required: ['path'],
    },
    danger: 'safe',
  },
  {
    name: 'write_file',
    description: 'Create or overwrite a file with the given content. Parent directories are created.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content'],
    },
    danger: 'actuating',
  },
  {
    name: 'list_dir',
    description: 'List a directory contents with types and sizes.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
    danger: 'safe',
  },
  {
    name: 'search_files',
    description: 'Recursively search filenames under a path (case-insensitive substring). Skips node_modules/.git/system dirs.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' }, query: { type: 'string' } },
      required: ['path', 'query'],
    },
    danger: 'safe',
  },
  {
    name: 'screenshot',
    description:
      'Capture the screen. The image is returned to you so you can see the desktop (requires a vision-capable model). Always screenshot before and after GUI actions to verify state.',
    parameters: { type: 'object', properties: {} },
    danger: 'safe',
  },
  {
    name: 'mouse_move',
    description: 'Move the mouse cursor to pixel coordinates.',
    parameters: {
      type: 'object',
      properties: { x: { type: 'number' }, y: { type: 'number' } },
      required: ['x', 'y'],
    },
    danger: 'actuating',
  },
  {
    name: 'mouse_click',
    description: 'Click at optional coordinates (moves there first if given). Supports left/right/middle and double-click.',
    parameters: {
      type: 'object',
      properties: {
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        double: { type: 'boolean' },
        x: { type: 'number' },
        y: { type: 'number' },
      },
    },
    danger: 'actuating',
  },
  {
    name: 'scroll',
    description: 'Scroll the mouse wheel up or down by a number of notches.',
    parameters: {
      type: 'object',
      properties: { direction: { type: 'string', enum: ['up', 'down'] }, amount: { type: 'number' } },
      required: ['direction', 'amount'],
    },
    danger: 'actuating',
  },
  {
    name: 'type_text',
    description: "Type text into the currently focused window via synthetic keystrokes. Newlines become Enter presses.",
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    danger: 'actuating',
  },
  {
    name: 'press_key',
    description: 'Press a single key in the focused window: enter, tab, esc, space, backspace, delete, up/down/left/right, home, end, pageup, pagedown, f1-f12 or a character.',
    parameters: {
      type: 'object',
      properties: { key: { type: 'string' } },
      required: ['key'],
    },
    danger: 'actuating',
  },
  {
    name: 'hotkey',
    description: 'Press a key combination, e.g. ["ctrl","shift","t"] or ["alt","f4"]. Windows win-key combos unsupported.',
    parameters: {
      type: 'object',
      properties: { keys: { type: 'array', items: { type: 'string' } } },
      required: ['keys'],
    },
    danger: 'actuating',
  },
  {
    name: 'list_windows',
    description: 'List top-level windows with handles, process names and titles.',
    parameters: { type: 'object', properties: {} },
    danger: 'safe',
  },
  {
    name: 'focus_window',
    description: 'Bring a window to front by handle number or title substring.',
    parameters: {
      type: 'object',
      properties: { handle: { type: 'number' }, title: { type: 'string' } },
    },
    danger: 'actuating',
  },
  {
    name: 'close_window',
    description: 'Politely close a window (WM_CLOSE) by handle or title substring.',
    parameters: {
      type: 'object',
      properties: { handle: { type: 'number' }, title: { type: 'string' } },
    },
    danger: 'actuating',
  },
  {
    name: 'clipboard_read',
    description: 'Read current clipboard text content.',
    parameters: { type: 'object', properties: {} },
    danger: 'actuating',
  },
  {
    name: 'clipboard_write',
    description: 'Set clipboard text content.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    danger: 'actuating',
  },
  {
    name: 'wait',
    description: 'Sleep for N seconds (max 60) to let apps load or animations finish.',
    parameters: {
      type: 'object',
      properties: { seconds: { type: 'number' } },
      required: ['seconds'],
    },
    danger: 'safe',
  },
  {
    name: 'task_done',
    description: 'Call this when the goal is fully accomplished (or impossible) with a concise summary of what was done.',
    parameters: {
      type: 'object',
      properties: { summary: { type: 'string' } },
      required: ['summary'],
    },
    danger: 'safe',
  },
];

async function waitMs(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

const handlers: Record<string, Handler> = {
  async shell(args) {
    try {
      const r = await runCommand(str(args.command), { timeoutMs: num(args.timeout_seconds) ? num(args.timeout_seconds)! * 1000 : 30000 });
      return ok(formatShell(r));
    } catch (e) {
      return fail(e);
    }
  },
  async read_file(args, ctx) {
    try {
      const opts = {
        workspaceRoot: ctx.workspaceRoot ?? process.cwd(),
        allowOutsideWorkspace: ctx.allowOutsideWorkspace,
      };
      return ok(await readFileExcerpt(str(args.path), num(args.max_bytes) ?? 60000, opts));
    } catch (e) {
      return fail(e);
    }
  },
  async write_file(args) {
    try {
      return ok(await writeFileFull(str(args.path), str(args.content)));
    } catch (e) {
      return fail(e);
    }
  },
  async list_dir(args, ctx) {
    try {
      const opts = {
        workspaceRoot: ctx.workspaceRoot ?? process.cwd(),
        allowOutsideWorkspace: ctx.allowOutsideWorkspace,
      };
      const entries = await listDir(str(args.path) || '.', 500, opts);
      const lines = entries.map((e) => `${e.type === 'dir' ? 'DIR ' : 'FILE'} ${e.name}${e.type === 'file' ? ` (${e.size}b)` : ''}`);
      return ok(lines.join('\n') || '[empty]');
    } catch (e) {
      return fail(e);
    }
  },
  async search_files(args, ctx) {
    try {
      const opts = {
        workspaceRoot: ctx.workspaceRoot ?? process.cwd(),
        allowOutsideWorkspace: ctx.allowOutsideWorkspace,
      };
      const results = await searchFiles(str(args.path) || '.', str(args.query), 200, opts);
      return ok(results.length ? results.join('\n') : 'No matches');
    } catch (e) {
      return fail(e);
    }
  },
  async screenshot(_args, ctx) {
    try {
      const shot = await captureScreenshot(ctx.screenshotDir);
      return ok(`Screenshot captured: ${shot.filePath} (${shot.width}x${shot.height})`, shot.imageBase64);
    } catch (e) {
      return fail(e);
    }
  },
  async mouse_move(args) {
    try {
      await mouseMove(num(args.x) ?? 0, num(args.y) ?? 0);
      return ok(`Cursor moved`);
    } catch (e) {
      return fail(e);
    }
  },
  async mouse_click(args) {
    try {
      const button = (str(args.button) || 'left') as 'left' | 'right' | 'middle';
      await mouseClick(button, args.double === true, num(args.x), num(args.y));
      return ok(`${args.double ? 'Double-clicked' : 'Clicked'} ${button}`);
    } catch (e) {
      return fail(e);
    }
  },
  async scroll(args) {
    try {
      await scroll((str(args.direction) || 'down') as 'up' | 'down', num(args.amount) ?? 3);
      return ok('Scrolled');
    } catch (e) {
      return fail(e);
    }
  },
  async type_text(args) {
    try {
      const text = str(args.text);
      await typeText(text);
      return ok(`Typed ${text.length} chars`);
    } catch (e) {
      return fail(e);
    }
  },
  async press_key(args) {
    try {
      await pressKey(str(args.key));
      return ok(`Pressed ${str(args.key)}`);
    } catch (e) {
      return fail(e);
    }
  },
  async hotkey(args) {
    try {
      const keys = Array.isArray(args.keys) ? args.keys.map(str) : [];
      await hotkey(keys);
      return ok(`Hotkey ${keys.join('+')}`);
    } catch (e) {
      return fail(e);
    }
  },
  async list_windows() {
    try {
      const wins = await listWindows();
      if (!wins.length) return ok('No visible windows found');
      return ok(wins.map((w) => `handle=${w.handle} pid=${w.pid} app=${w.name} :: ${w.title}`).join('\n'));
    } catch (e) {
      return fail(e);
    }
  },
  async focus_window(args) {
    try {
      return ok(await focusWindow({ handle: num(args.handle), title: str(args.title) || undefined }));
    } catch (e) {
      return fail(e);
    }
  },
  async close_window(args) {
    try {
      return ok(await closeWindow({ handle: num(args.handle), title: str(args.title) || undefined }));
    } catch (e) {
      return fail(e);
    }
  },
  async clipboard_read(_args, ctx) {
    try {
      if (ctx.allowClipboardRead !== true) {
        return fail('Clipboard read requires explicit user approval');
      }
      const text = await clipboardRead({ approved: true });
      return ok(text || '[clipboard empty]');
    } catch (e) {
      return fail(e);
    }
  },
  async clipboard_write(args) {
    try {
      await clipboardWrite(str(args.text));
      return ok('Clipboard set');
    } catch (e) {
      return fail(e);
    }
  },
  async wait(args) {
    const s = Math.min(Math.max(num(args.seconds) ?? 1, 0.1), 60);
    await waitMs(s * 1000);
    return ok(`Waited ${s}s`);
  },
  async task_done(args) {
    return ok(str(args.summary) || 'Done');
  },
};

export function getToolDefs(): ToolDefinition[] {
  return defs;
}

export function getToolDef(name: string): ToolDefinition | undefined {
  return defs.find((d) => d.name === name);
}

export async function runTool(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const handler = handlers[name];
  if (!handler) return fail(`Unknown tool: ${name}`);
  try {
    return await handler(args ?? {}, ctx);
  } catch (e) {
    return fail(e);
  }
}

export function screenshotDirFor(userDataDir: string): string {
  return path.join(userDataDir, 'screenshots');
}
