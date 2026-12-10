import { isWindows, runCommand } from './shell';

function psQuote(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

function shQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

export interface ClipboardReadOptions {
  approved?: boolean;
}

export async function clipboardRead(opts: ClipboardReadOptions = {}): Promise<string> {
  if (opts.approved !== true) {
    throw new Error('Access denied: clipboard read requires explicit approval');
  }
  if (isWindows()) {
    const r = await runCommand('Get-Clipboard -Raw', { timeoutMs: 10000 });
    if (r.code !== 0) throw new Error(r.stderr || 'clipboard read failed');
    return r.stdout.replace(/\r?\n$/, '');
  }
  const r = await runCommand('xclip -selection clipboard -o 2>/dev/null || xsel --clipboard --output 2>/dev/null', {
    timeoutMs: 10000,
  });
  if (r.code !== 0) throw new Error(r.stderr || 'xclip/xsel unavailable');
  return r.stdout;
}

export async function clipboardWrite(text: string): Promise<void> {
  if (isWindows()) {
    const r = await runCommand(`Set-Clipboard -Value ${psQuote(text)}`, { timeoutMs: 10000 });
    if (r.code !== 0) throw new Error(r.stderr || 'clipboard write failed');
    return;
  }
  const r = await runCommand(
    `printf %s ${shQuote(text)} | xclip -selection clipboard 2>/dev/null || printf %s ${shQuote(text)} | xsel --clipboard --input`,
    { timeoutMs: 10000 }
  );
  if (r.code !== 0) throw new Error(r.stderr || 'xclip/xsel unavailable');
}
