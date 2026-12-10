import { isWindows, runCommand, runCommandArgs, runPowerShell, xdotoolAvailable } from './shell';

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

const MODIFIERS: Record<string, string> = {
  ctrl: '^',
  control: '^',
  alt: '%',
  shift: '+',
};

// Exact-case canonical X11 keysyms for Linux xdotool (checked on !isWindows() only)
const LINUX_XDOTOOL_EXACT_KEYS = new Map<string, string>([
  ['Return', 'Return'],
  ['Escape', 'Escape'],
  ['BackSpace', 'BackSpace'],
  ['Tab', 'Tab'],
  ['Delete', 'Delete'],
  ['Insert', 'Insert'],
  ['Home', 'Home'],
  ['End', 'End'],
  ['Up', 'Up'],
  ['Down', 'Down'],
  ['Left', 'Left'],
  ['Right', 'Right'],
  ['Page_Up', 'Page_Up'],
  ['Page_Down', 'Page_Down'],
  ['Prior', 'Prior'],
  ['Next', 'Next'],
  ['Super_L', 'Super_L'],
  ['Super_R', 'Super_R'],
  ['Meta_L', 'Meta_L'],
  ['Meta_R', 'Meta_R'],
  ['Caps_Lock', 'Caps_Lock'],
  ['Num_Lock', 'Num_Lock'],
  ['Scroll_Lock', 'Scroll_Lock'],
  ['Print', 'Print'],
  ['Pause', 'Pause'],
  ['Menu', 'Menu'],
  ['KP_Enter', 'KP_Enter'],
]);

// Case-insensitive Linux xdotool keysym aliases mapped to canonical X11 keysyms
const LINUX_XDOTOOL_KEY_ALIASES = new Map<string, string>([
  ['super', 'Super_L'],
  ['super_l', 'Super_L'],
  ['super_r', 'Super_R'],
  ['meta_l', 'Meta_L'],
  ['meta_r', 'Meta_R'],
  ['page_up', 'Page_Up'],
  ['page_down', 'Page_Down'],
  ['prior', 'Prior'],
  ['next', 'Next'],
  ['caps_lock', 'Caps_Lock'],
  ['capslock', 'Caps_Lock'],
  ['num_lock', 'Num_Lock'],
  ['numlock', 'Num_Lock'],
  ['scroll_lock', 'Scroll_Lock'],
  ['scrolllock', 'Scroll_Lock'],
  ['print', 'Print'],
  ['print_screen', 'Print'],
  ['printscreen', 'Print'],
  ['pause', 'Pause'],
  ['menu', 'Menu'],
  ['kp_enter', 'KP_Enter'],
  ['minus', 'minus'],
  ['plus', 'plus'],
  ['equal', 'equal'],
  ['comma', 'comma'],
  ['period', 'period'],
  ['slash', 'slash'],
  ['backslash', 'backslash'],
  ['semicolon', 'semicolon'],
  ['apostrophe', 'apostrophe'],
  ['grave', 'grave'],
  ['bracketleft', 'bracketleft'],
  ['bracketright', 'bracketright'],
  ['underscore', 'underscore'],
]);

function normalizeNonModifierKey(key: string): { normalized: string; sendKey: string } {
  if (typeof key !== 'string' || !/^[\x21-\x7e]+$/.test(key)) {
    throw new Error(`Invalid key: ${JSON.stringify(key)}`);
  }
  const k = key.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(MODIFIERS, k)) {
    throw new Error(`Invalid key "${key}": modifiers must be passed to hotkey()`);
  }
  if (!isWindows() && LINUX_XDOTOOL_EXACT_KEYS.has(key)) {
    return { normalized: LINUX_XDOTOOL_EXACT_KEYS.get(key)!, sendKey: '' };
  }
  if (/^f([1-9]|1[0-2])$/.test(k)) {
    return { normalized: k, sendKey: `{${k.toUpperCase()}}` };
  }
  if (Object.prototype.hasOwnProperty.call(KEY_TOKENS, k)) {
    return { normalized: k, sendKey: KEY_TOKENS[k] };
  }
  if (/^[a-z0-9]$/.test(k)) {
    return { normalized: k, sendKey: k };
  }
  if (!isWindows() && LINUX_XDOTOOL_KEY_ALIASES.has(k)) {
    return { normalized: LINUX_XDOTOOL_KEY_ALIASES.get(k)!, sendKey: '' };
  }
  const extra = !isWindows() ? ', or an allowlisted Linux xdotool keysym' : '';
  throw new Error(
    `Invalid key "${key}": allowed keys are ${Object.keys(KEY_TOKENS).join(', ')}, f1-f12, a single alphanumeric character${extra}`
  );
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
  if (!/^[A-Za-z0-9_]+(\+[A-Za-z0-9_]+)*$/.test(combo)) {
    throw new Error(`Invalid xdotool key combo: ${JSON.stringify(combo)}`);
  }
  if (!(await xdotoolAvailable())) throw new Error('xdotool not installed');
  const r = await runCommandArgs('xdotool', ['key', combo], { timeoutMs: 10000 });
  if (r.code !== 0) throw new Error(r.stderr);
}

export async function typeText(text: string): Promise<void> {
  if (!text) return;
  if (!isWindows()) {
    if (!(await xdotoolAvailable())) throw new Error('xdotool not installed');
    const r = await runCommandArgs('xdotool', ['type', '--delay', '10', '--', text], { timeoutMs: 10000 });
    if (r.code !== 0) throw new Error(r.stderr);
    return;
  }
  await sendKeysRaw(escapeSendKeys(text.slice(0, 4000)));
  if (text.length > 4000) {
    const rest = text.slice(4000);
    await sendKeysRaw(escapeSendKeys(rest));
  }
}

export async function pressKey(key: string): Promise<void> {
  const { normalized, sendKey } = normalizeNonModifierKey(key);
  if (!isWindows()) {
    await xdotoolKey(normalized);
    return;
  }
  await sendKeysRaw(sendKey);
}

export async function hotkey(keys: string[]): Promise<void> {
  if (!Array.isArray(keys) || !keys.length) throw new Error('no keys provided');
  const modifierParts: string[] = [];
  let prefix = '';
  let lastKey: { normalized: string; sendKey: string } | null = null;
  for (const raw of keys) {
    if (typeof raw !== 'string' || !/^[\x21-\x7e]+$/.test(raw)) {
      throw new Error(`Invalid key: ${JSON.stringify(raw)}`);
    }
    const k = raw.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(MODIFIERS, k)) {
      prefix += MODIFIERS[k];
      modifierParts.push(k);
    } else {
      if (lastKey !== null) {
        throw new Error(`hotkey accepts only one non-modifier key (got "${lastKey.normalized}" and "${raw}")`);
      }
      lastKey = normalizeNonModifierKey(raw);
    }
  }
  if (lastKey === null) throw new Error('hotkey needs one non-modifier key (Windows win-key combos unsupported)');
  if (!isWindows()) {
    await xdotoolKey([...modifierParts, lastKey.normalized].join('+'));
    return;
  }
  await sendKeysRaw(`${prefix}${lastKey.sendKey}`);
}
