import { isWindows, runCommand, runPowerShell, xdotoolAvailable } from './shell';

const U32 = `Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class HC32{[DllImport("user32.dll")]public static extern bool SetCursorPos(int x,int y);[DllImport("user32.dll")]public static extern void mouse_event(uint f,uint dx,uint dy,uint d,UIntPtr e);}'`;

function psMove(x: number, y: number): string {
  return `${U32}; [HC32]::SetCursorPos(${Math.round(x)},${Math.round(y)}) | Out-Null`;
}

function psClick(button: 'left' | 'right' | 'middle', double: boolean, x?: number, y?: number): string {
  const flags: Record<string, [number, number]> = { left: [2, 4], right: [8, 16], middle: [32, 64] };
  const [down, up] = flags[button];
  let script = '';
  if (typeof x === 'number' && typeof y === 'number') script += `${U32}; [HC32]::SetCursorPos(${Math.round(x)},${Math.round(y)}) | Out-Null; `;
  else script += `${U32}; `;
  const pair = `[HC32]::mouse_event(${down},0,0,0,[UIntPtr]::Zero); Start-Sleep -Milliseconds 40; [HC32]::mouse_event(${up},0,0,0,[UIntPtr]::Zero)`;
  script += pair;
  if (double) script += `; Start-Sleep -Milliseconds 80; ${pair}`;
  return script;
}

function psScroll(direction: 'up' | 'down', amount: number): string {
  const n = Math.min(Math.max(Math.round(amount), 1), 10);
  const delta = direction === 'up' ? 120 : -120;
  return `${U32}; for($i=0;$i -lt ${n};$i++){ [HC32]::mouse_event(0x0800,0,0,${delta},[UIntPtr]::Zero); Start-Sleep -Milliseconds 60 }`;
}

export function escapeSendKeys(text: string): string {
  let out = '';
  for (const ch of text) {
    if ('+^%~(){}'.includes(ch)) out += `{${ch}}`;
    else out += ch;
  }
  return out.replace(/'/g, "''").replace(/\r\n/g, '{ENTER}').replace(/\r/g, '{ENTER}').replace(/\n/g, '{ENTER}');
}

const KEY_TOKENS: Record<string, string> = {
  enter: '{ENTER}',
  return: '{ENTER}',
  tab: '{TAB}',
  esc: '{ESC}',
  escape: '{ESC}',
  space: ' ',
  backspace: '{BACKSPACE}',
  delete: '{DELETE}',
  del: '{DELETE}',
  insert: '{INSERT}',
  home: '{HOME}',
  end: '{END}',
  pageup: '{PGUP}',
  pagedown: '{PGDN}',
  up: '{UP}',
  down: '{DOWN}',
  left: '{LEFT}',
  right: '{RIGHT}',
};

function keyToken(key: string): string {
  const k = key.toLowerCase();
  if (/^f([1-9]|1[0-2])$/.test(k)) return `{${k.toUpperCase()}}`;
  if (KEY_TOKENS[k] !== undefined) return KEY_TOKENS[k];
  return k.length === 1 ? k : `{${k.toUpperCase()}}`;
}

export async function mouseMove(x: number, y: number): Promise<void> {
  if (isWindows()) {
    const r = await runPowerShell(psMove(x, y), 15000);
    if (r.code !== 0 && !r.timedOut) throw new Error(r.stderr || 'SetCursorPos failed');
    return;
  }
  if (!(await xdotoolAvailable())) throw new Error('xdotool not installed');
  const r = await runCommand(`xdotool mousemove ${Math.round(x)} ${Math.round(y)}`, { timeoutMs: 10000 });
  if (r.code !== 0) throw new Error(r.stderr);
}

export async function mouseClick(
  button: 'left' | 'right' | 'middle',
  double: boolean,
  x?: number,
  y?: number
): Promise<void> {
  if (isWindows()) {
    const r = await runPowerShell(psClick(button, double, x, y), 15000);
    if (r.code !== 0 && !r.timedOut) throw new Error(r.stderr || 'click failed');
    return;
  }
  if (!(await xdotoolAvailable())) throw new Error('xdotool not installed');
  const btn = button === 'left' ? 1 : button === 'right' ? 3 : 2;
  let cmd = typeof x === 'number' && typeof y === 'number' ? `xdotool mousemove ${Math.round(x)} ${Math.round(y)} && ` : '';
  cmd += double ? `xdotool click --repeat 2 --delay 90 ${btn}` : `xdotool click ${btn}`;
  const r = await runCommand(cmd, { timeoutMs: 10000 });
  if (r.code !== 0) throw new Error(r.stderr);
}

export async function scroll(direction: 'up' | 'down', amount: number): Promise<void> {
  if (isWindows()) {
    const r = await runPowerShell(psScroll(direction, amount), 20000);
    if (r.code !== 0 && !r.timedOut) throw new Error(r.stderr || 'scroll failed');
    return;
  }
  if (!(await xdotoolAvailable())) throw new Error('xdotool not installed');
  const clicks = Array(Math.min(Math.max(amount, 1), 10)).fill(direction === 'up' ? 4 : 5).join(' ');
  const r = await runCommand(`xdotool click ${clicks}`, { timeoutMs: 15000 });
  if (r.code !== 0) throw new Error(r.stderr);
}

async function sendKeysRaw(tokens: string): Promise<void> {
  const script = `Add-Type -AssemblyName System.Windows.Forms\n[System.Windows.Forms.SendKeys]::SendWait('${tokens}')`;
  const r = await runPowerShell(script, 30000);
  if (r.code !== 0 && !r.timedOut) throw new Error(r.stderr || 'SendKeys failed');
}

async function xdotoolKey(combo: string): Promise<void> {
  if (!(await xdotoolAvailable())) throw new Error('xdotool not installed');
  const r = await runCommand(`xdotool key ${combo}`, { timeoutMs: 10000 });
  if (r.code !== 0) throw new Error(r.stderr);
}

export async function typeText(text: string): Promise<void> {
  if (!text) return;
  if (!isWindows()) {
    const escaped = text.replace(/'/g, `'\\''`);
    await xdotoolKey(`type --delay 10 -- '${escaped}'`);
    return;
  }
  await sendKeysRaw(escapeSendKeys(text.slice(0, 4000)));
  if (text.length > 4000) {
    const rest = text.slice(4000);
    await sendKeysRaw(escapeSendKeys(rest));
  }
}

export async function pressKey(key: string): Promise<void> {
  if (!isWindows()) {
    await xdotoolKey(key.toLowerCase());
    return;
  }
  await sendKeysRaw(keyToken(key));
}

export async function hotkey(keys: string[]): Promise<void> {
  if (!keys.length) throw new Error('no keys provided');
  if (!isWindows()) {
    await xdotoolKey(keys.join('+'));
    return;
  }
  const mods: Record<string, string> = { ctrl: '^', control: '^', alt: '%', shift: '+' };
  let prefix = '';
  let last: string | null = null;
  for (const k of keys) {
    const m = mods[k.toLowerCase()];
    if (m) prefix += m;
    else last = k;
  }
  if (last === null) throw new Error('hotkey needs one non-modifier key (Windows win-key combos unsupported)');
  await sendKeysRaw(`${prefix}${keyToken(last)}`);
}
