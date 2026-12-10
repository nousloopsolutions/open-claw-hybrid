const assert = require('assert');
const cp = require('child_process');
const { EventEmitter } = require('events');

const spawnCalls = [];
const psCalls = [];

cp.spawn = (cmd, args, opts) => {
  spawnCalls.push({ cmd, args: Array.isArray(args) ? [...args] : args, opts });
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  queueMicrotask(() => {
    if (cmd === 'bash' && Array.isArray(args) && args[0] === '-c' && args[1] === 'command -v xdotool') {
      child.stdout.emit('data', Buffer.from('/usr/bin/xdotool\n'));
    }
    child.emit('close', 0);
  });
  return child;
};

const shell = require('./dist/main/desktop/shell.js');
shell.runPowerShell = async (script, timeoutMs) => {
  psCalls.push({ script, timeoutMs });
  return { code: 0, stdout: '', stderr: '', timedOut: false };
};

const input = require('./dist/main/desktop/input.js');
const tools = require('./dist/main/desktop/tools.js');

function resetCalls() {
  spawnCalls.length = 0;
  psCalls.length = 0;
}

async function withPlatform(platform, fn) {
  const original = process.platform;
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, 'platform', { value: original, configurable: true });
  }
}

async function expectRejectedBeforeRun(label, fn) {
  resetCalls();
  let err = null;
  try {
    await fn();
  } catch (e) {
    err = e;
  }
  assert(err instanceof Error, `${label}: expected rejection Error, but succeeded (spawns=${JSON.stringify(spawnCalls)}, ps=${JSON.stringify(psCalls)})`);
  assert.strictEqual(spawnCalls.length, 0, `${label}: expected 0 spawn calls before rejection, got ${JSON.stringify(spawnCalls)}`);
  assert.strictEqual(psCalls.length, 0, `${label}: expected 0 PowerShell calls before rejection, got ${JSON.stringify(psCalls)}`);
}

function lastXdotoolSpawn() {
  const xdo = spawnCalls.filter((c) => c.cmd !== 'bash');
  assert.strictEqual(xdo.length, 1, `expected 1 direct xdotool spawn (no bash shell), got spawns=${JSON.stringify(spawnCalls)}`);
  return xdo[0];
}

function lastPsSendWait() {
  assert.strictEqual(psCalls.length, 1, `expected 1 PowerShell call, got ${psCalls.length}`);
  const m = psCalls[0].script.match(/\[System\.Windows\.Forms\.SendKeys\]::SendWait\('(.*)'\)$/s);
  assert(m, `unexpected PowerShell script: ${psCalls[0].script}`);
  return m[1];
}

async function main() {
  let failures = 0;
  const runCase = async (name, fn) => {
    try {
      await fn();
      console.log(`PASS: ${name}`);
    } catch (e) {
      failures++;
      console.error(`FAIL: ${name}\n  ${e && e.message ? e.message : String(e)}`);
    }
  };

  const injectionInputs = [
    'a; touch x',
    "'",
    '`id`',
    '`',
    '$(whoami)',
    '$(id)',
    ';',
    '$',
    '(a)',
    '{ENTER}',
    '"',
    '\\',
    ' ',
    '\n',
    '\r',
    '\t',
    '\0',
    '',
    'unknown_key',
    'f13',
    'f0',
    'ctrl+c',
    'enter ',
    ' a',
    'toString',
    'constructor',
    '__proto__',
    '\u212a',
    'ctrl',
    'shift',
    'alt',
  ];

  // 1. Linux rejections before any command runs
  await withPlatform('linux', async () => {
    for (const bad of injectionInputs) {
      await runCase(`linux pressKey rejects ${JSON.stringify(bad)}`, () =>
        expectRejectedBeforeRun(`linux pressKey(${JSON.stringify(bad)})`, () => input.pressKey(bad))
      );
      await runCase(`linux hotkey rejects ['ctrl', ${JSON.stringify(bad)}]`, () =>
        expectRejectedBeforeRun(`linux hotkey(['ctrl', ${JSON.stringify(bad)}])`, () => input.hotkey(['ctrl', bad]))
      );
    }

    await runCase(`linux hotkey rejects injection in first arg ['a; touch x', 'c']`, () =>
      expectRejectedBeforeRun(`linux hotkey(['a; touch x', 'c'])`, () => input.hotkey(['a; touch x', 'c']))
    );
    await runCase(`linux hotkey rejects empty array`, () =>
      expectRejectedBeforeRun(`linux hotkey([])`, () => input.hotkey([]))
    );
    await runCase(`linux hotkey rejects modifier-only ['ctrl']`, () =>
      expectRejectedBeforeRun(`linux hotkey(['ctrl'])`, () => input.hotkey(['ctrl']))
    );
    await runCase(`linux hotkey rejects multiple non-modifiers ['ctrl', 'a', 'b']`, () =>
      expectRejectedBeforeRun(`linux hotkey(['ctrl', 'a', 'b'])`, () => input.hotkey(['ctrl', 'a', 'b']))
    );
    await runCase(`linux hotkey rejects unsupported modifier ['win', 'r']`, () =>
      expectRejectedBeforeRun(`linux hotkey(['win', 'r'])`, () => input.hotkey(['win', 'r']))
    );
    await runCase(`linux hotkey rejects unsupported modifier ['super', 'l']`, () =>
      expectRejectedBeforeRun(`linux hotkey(['super', 'l'])`, () => input.hotkey(['super', 'l']))
    );

    // Linux valid keys and combos (no shell, direct xdotool args)
    const validPressLinux = [
      ['enter', 'enter'],
      ['Enter', 'enter'],
      ['return', 'return'],
      ['tab', 'tab'],
      ['esc', 'esc'],
      ['escape', 'escape'],
      ['space', 'space'],
      ['backspace', 'backspace'],
      ['delete', 'delete'],
      ['del', 'del'],
      ['insert', 'insert'],
      ['home', 'home'],
      ['end', 'end'],
      ['pageup', 'pageup'],
      ['pagedown', 'pagedown'],
      ['up', 'up'],
      ['down', 'down'],
      ['left', 'left'],
      ['right', 'right'],
      ['f1', 'f1'],
      ['F4', 'f4'],
      ['f12', 'f12'],
      ['a', 'a'],
      ['A', 'a'],
      ['0', '0'],
      ['9', '9'],
    ];

    for (const [key, expected] of validPressLinux) {
      await runCase(`linux pressKey(${JSON.stringify(key)}) -> xdotool ['key', ${JSON.stringify(expected)}]`, async () => {
        resetCalls();
        await input.pressKey(key);
        const call = lastXdotoolSpawn();
        assert.deepStrictEqual(call.args, ['key', expected]);
        assert.strictEqual(call.opts && call.opts.shell, false);
      });
    }

    const validHotkeyLinux = [
      [['ctrl', 'shift', 't'], 'ctrl+shift+t'],
      [['alt', 'f4'], 'alt+f4'],
      [['control', 'c'], 'control+c'],
      [['Ctrl', 'Shift', 'T'], 'ctrl+shift+t'],
    ];

    for (const [keys, expected] of validHotkeyLinux) {
      await runCase(`linux hotkey(${JSON.stringify(keys)}) -> xdotool ['key', ${JSON.stringify(expected)}]`, async () => {
        resetCalls();
        await input.hotkey(keys);
        const call = lastXdotoolSpawn();
        assert.deepStrictEqual(call.args, ['key', expected]);
        assert.strictEqual(call.opts && call.opts.shell, false);
      });
    }

    await runCase(`linux typeText uses direct xdotool args without shell`, async () => {
      resetCalls();
      const sample = "it's $(ok) `x`; ls";
      await input.typeText(sample);
      const call = lastXdotoolSpawn();
      assert.deepStrictEqual(call.args, ['type', '--delay', '10', '--', sample]);
      assert.strictEqual(call.opts && call.opts.shell, false);
    });

    await runCase(`tools runTool press_key rejects injection cleanly`, async () => {
      resetCalls();
      const res = await tools.runTool('press_key', { key: 'a; touch x' }, { screenshotDir: '/tmp' });
      assert.strictEqual(res.ok, false);
      assert(/ERROR:/.test(res.output), `expected ERROR prefix, got ${res.output}`);
      assert.strictEqual(spawnCalls.length, 0);
    });

    await runCase(`tools runTool hotkey rejects injection cleanly`, async () => {
      resetCalls();
      const res = await tools.runTool('hotkey', { keys: ['ctrl', "'"] }, { screenshotDir: '/tmp' });
      assert.strictEqual(res.ok, false);
      assert(/ERROR:/.test(res.output), `expected ERROR prefix, got ${res.output}`);
      assert.strictEqual(spawnCalls.length, 0);
    });

    await runCase(`tools runTool press_key accepts valid key`, async () => {
      resetCalls();
      const res = await tools.runTool('press_key', { key: 'enter' }, { screenshotDir: '/tmp' });
      assert.strictEqual(res.ok, true);
      assert.deepStrictEqual(lastXdotoolSpawn().args, ['key', 'enter']);
    });
  });

  // 2. Windows rejections before any command runs & valid SendWait payloads
  await withPlatform('win32', async () => {
    for (const bad of injectionInputs) {
      await runCase(`win32 pressKey rejects ${JSON.stringify(bad)}`, () =>
        expectRejectedBeforeRun(`win32 pressKey(${JSON.stringify(bad)})`, () => input.pressKey(bad))
      );
      await runCase(`win32 hotkey rejects ['ctrl', ${JSON.stringify(bad)}]`, () =>
        expectRejectedBeforeRun(`win32 hotkey(['ctrl', ${JSON.stringify(bad)}])`, () => input.hotkey(['ctrl', bad]))
      );
    }

    await runCase(`win32 hotkey rejects injection in first arg ['a; touch x', 'c']`, () =>
      expectRejectedBeforeRun(`win32 hotkey(['a; touch x', 'c'])`, () => input.hotkey(['a; touch x', 'c']))
    );
    await runCase(`win32 hotkey rejects empty array`, () =>
      expectRejectedBeforeRun(`win32 hotkey([])`, () => input.hotkey([]))
    );
    await runCase(`win32 hotkey rejects modifier-only ['ctrl']`, () =>
      expectRejectedBeforeRun(`win32 hotkey(['ctrl'])`, () => input.hotkey(['ctrl']))
    );
    await runCase(`win32 hotkey rejects multiple non-modifiers ['ctrl', 'a', 'b']`, () =>
      expectRejectedBeforeRun(`win32 hotkey(['ctrl', 'a', 'b'])`, () => input.hotkey(['ctrl', 'a', 'b']))
    );
    await runCase(`win32 hotkey rejects unsupported modifier ['win', 'r']`, () =>
      expectRejectedBeforeRun(`win32 hotkey(['win', 'r'])`, () => input.hotkey(['win', 'r']))
    );

    const validPressWin = [
      ['enter', '{ENTER}'],
      ['Enter', '{ENTER}'],
      ['return', '{ENTER}'],
      ['tab', '{TAB}'],
      ['esc', '{ESC}'],
      ['escape', '{ESC}'],
      ['space', ' '],
      ['backspace', '{BACKSPACE}'],
      ['delete', '{DELETE}'],
      ['del', '{DELETE}'],
      ['insert', '{INSERT}'],
      ['home', '{HOME}'],
      ['end', '{END}'],
      ['pageup', '{PGUP}'],
      ['pagedown', '{PGDN}'],
      ['up', '{UP}'],
      ['down', '{DOWN}'],
      ['left', '{LEFT}'],
      ['right', '{RIGHT}'],
      ['f1', '{F1}'],
      ['F4', '{F4}'],
      ['f12', '{F12}'],
      ['a', 'a'],
      ['A', 'a'],
      ['5', '5'],
    ];

    for (const [key, expected] of validPressWin) {
      await runCase(`win32 pressKey(${JSON.stringify(key)}) -> SendWait(${JSON.stringify(expected)})`, async () => {
        resetCalls();
        await input.pressKey(key);
        assert.strictEqual(lastPsSendWait(), expected);
      });
    }

    const validHotkeyWin = [
      [['ctrl', 'shift', 't'], '^+t'],
      [['alt', 'f4'], '%{F4}'],
      [['control', 'c'], '^c'],
      [['Ctrl', 'Shift', 'T'], '^+t'],
    ];

    for (const [keys, expected] of validHotkeyWin) {
      await runCase(`win32 hotkey(${JSON.stringify(keys)}) -> SendWait(${JSON.stringify(expected)})`, async () => {
        resetCalls();
        await input.hotkey(keys);
        assert.strictEqual(lastPsSendWait(), expected);
      });
    }
  });

  console.log(`\nSummary: ${failures === 0 ? 'ALL PASSED' : `${failures} FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
