import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface ShellResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

const MAX_CAPTURE = 40000;

export function isWindows(): boolean {
  return process.platform === 'win32';
}

export interface CommandOptions {
  timeoutMs?: number;
  cwd?: string;
}

async function spawnAndCollect(
  command: string,
  args: string[],
  opts: CommandOptions & { windowsHide?: boolean } = {}
): Promise<ShellResult> {
  const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? 30000, 1000), 300000);
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      ...(opts.windowsHide !== undefined ? { windowsHide: opts.windowsHide } : {}),
      shell: false,
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {}
    }, timeoutMs);

    const cap = (cur: string, chunk: string): string => {
      const next = cur + chunk;
      return next.length > MAX_CAPTURE ? next.slice(0, MAX_CAPTURE) : next;
    };

    child.stdout?.on('data', (d: Buffer) => {
      stdout = cap(stdout, d.toString());
    });
    child.stderr?.on('data', (d: Buffer) => {
      stderr = cap(stderr, d.toString());
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}\n${String(err)}`.trim(), timedOut });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

export async function runCommandArgs(command: string, args: string[], opts: CommandOptions = {}): Promise<ShellResult> {
  return spawnAndCollect(command, args, opts);
}

export async function runCommand(command: string, opts: CommandOptions = {}): Promise<ShellResult> {
  return isWindows()
    ? spawnAndCollect(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command],
        { ...opts, windowsHide: true }
      )
    : spawnAndCollect('bash', ['-c', command], opts);
}

export async function runPowerShell(script: string, timeoutMs = 30000): Promise<ShellResult> {
  if (!isWindows()) {
    return { code: 1, stdout: '', stderr: 'PowerShell automation is only available on Windows', timedOut: false };
  }
  const file = path.join(os.tmpdir(), `hc_${Date.now()}_${Math.random().toString(36).slice(2)}.ps1`);
  await fs.promises.writeFile(file, script, 'utf8');
  try {
    return await runCommand(`& '${file.replace(/'/g, "''")}'`, { timeoutMs });
  } finally {
    fs.promises.unlink(file).catch(() => {});
  }
}

export async function xdotoolAvailable(): Promise<boolean> {
  const r = await runCommand('command -v xdotool', { timeoutMs: 5000 });
  return r.code === 0 && r.stdout.trim().length > 0;
}

export function formatShell(r: ShellResult): string {
  const parts: string[] = [];
  parts.push(r.timedOut ? 'exit: TIMEOUT' : `exit: ${r.code ?? 'error'}`);
  if (r.stdout.trim()) parts.push(`--- stdout ---\n${r.stdout.trim()}`);
  if (r.stderr.trim()) parts.push(`--- stderr ---\n${r.stderr.trim()}`);
  return parts.join('\n');
}
