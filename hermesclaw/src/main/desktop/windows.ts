import { isWindows, runCommand, runPowerShell } from './shell';

export interface WindowInfo {
  handle: string;
  pid: string;
  name: string;
  title: string;
}

const WIN_ENUM = `$p = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object @{n='pid';e={$_.Id}}, @{n='name';e={$_.ProcessName}}, @{n='title';e={$_.MainWindowTitle}}, @{n='handle';e={$_.MainWindowHandle}}
ConvertTo-Json -InputObject @($p) -Compress`;

const U32WIN = `Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class HCWIN{[DllImport("user32.dll")]public static extern bool ShowWindow(IntPtr h,int cmd);[DllImport("user32.dll")]public static extern bool SetForegroundWindow(IntPtr h);[DllImport("user32.dll")]public static extern bool PostMessage(IntPtr h,uint m,UIntPtr w,IntPtr l);}'`;

export async function listWindows(): Promise<WindowInfo[]> {
  if (isWindows()) {
    const r = await runPowerShell(WIN_ENUM, 20000);
    if (r.code !== 0 && !r.timedOut) throw new Error(r.stderr || 'window enumeration failed');
    const parsed = JSON.parse(r.stdout || '[]') as Record<string, unknown>[];
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    return arr
      .filter((w) => w && w.handle)
      .map((w) => ({
        handle: String(w.handle ?? ''),
        pid: String(w.pid ?? ''),
        name: String(w.name ?? ''),
        title: String(w.title ?? ''),
      }));
  }
  const r = await runCommand('wmctrl -l', { timeoutMs: 10000 });
  if (r.code !== 0) throw new Error(r.stderr || 'wmctrl unavailable on this system');
  return r.stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const m = line.match(/^(\S+)\s+(-?\d+)\s+(\d+)\s+(\S+)\s?(.*)$/);
      if (!m) return { handle: '', pid: '', name: '', title: line };
      return { handle: m[1], pid: m[3], name: m[4], title: m[5] };
    })
    .filter((w) => w.handle);
}

async function resolveHandle(title?: string): Promise<number | null> {
  if (!title) return null;
  const wins = await listWindows();
  const lower = title.toLowerCase();
  const hit = wins.find((w) => w.title.toLowerCase().includes(lower));
  if (!hit) return null;
  const n = Number.parseInt(hit.handle, 16);
  return Number.isFinite(n) ? n : null;
}

export async function focusWindow(opts: { handle?: number; title?: string }): Promise<string> {
  let handle = opts.handle ?? null;
  if (!handle && opts.title) handle = await resolveHandle(opts.title);
  if (!handle) throw new Error('No matching window found');

  if (isWindows()) {
    const script = `${U32WIN}; [HCWIN]::ShowWindow([IntPtr]${handle},9) | Out-Null; Start-Sleep -Milliseconds 120; [HCWIN]::SetForegroundWindow([IntPtr]${handle}) | Out-Null`;
    const r = await runPowerShell(script, 15000);
    if (r.code !== 0 && !r.timedOut) throw new Error(r.stderr || 'focus failed');
    return `Focused window ${handle}`;
  }
  const r = await runCommand(`wmctrl -i -a ${handle}`, { timeoutMs: 10000 });
  if (r.code !== 0) throw new Error(r.stderr);
  return `Focused window ${handle}`;
}

export async function closeWindow(opts: { handle?: number; title?: string }): Promise<string> {
  let handle = opts.handle ?? null;
  if (!handle && opts.title) handle = await resolveHandle(opts.title);
  if (!handle) throw new Error('No matching window found');

  if (isWindows()) {
    const script = `${U32WIN}; [HCWIN]::PostMessage([IntPtr]${handle},0x0010,[UIntPtr]::Zero,[IntPtr]::Zero) | Out-Null`;
    const r = await runPowerShell(script, 15000);
    if (r.code !== 0 && !r.timedOut) throw new Error(r.stderr || 'close failed');
    return `Sent close request to window ${handle}`;
  }
  const r = await runCommand(`wmctrl -ic ${handle}`, { timeoutMs: 10000 });
  if (r.code !== 0) throw new Error(r.stderr);
  return `Closed window ${handle}`;
}
