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
  assert(
    err instanceof Error,
    `${label}: expected rejection Error, but succeeded (spawns=${JSON.stringify(spawnCalls)}, ps=${JSON.stringify(psCalls)})`
  );
  assert.strictEqual(spawnCalls.length, 0, `${label}: expected 0 spawn calls before rejection, got ${JSON.stringify(spawnCalls)}`);
  assert.strictEqual(psCalls.length, 0, `${label}: expected 0 PowerShell calls before rejection, got ${JSON.stringify(psCalls)}`);
}

function lastXdotoolSpawn() {
  const xdo = spawnCalls.filter((c) => c.cmd !== 'bash');
  assert.strictEqual(xdo.length, 1, `expected 1 direct xdotool spawn (no bash shell), got spawns=${JSON.stringify(spawnCalls)}`);
  assert.strictEqual(xdo[0].cmd, 'xdotool', `expected cmd 'xdotool', got ${xdo[0].cmd}`);
  assert.strictEqual(xdo[0].opts && xdo[0].opts.shell, false, `expected shell: false, got ${JSON.stringify(xdo[0].opts)}`);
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

  await withPlatform('linux', async () => {
    const allowedLinuxKeys = [
      ['super', 'Super_L'],
      ['Super_L', 'Super_L'],
      ['super_l', 'Super_L'],
      ['Super_R', 'Super_R'],
      ['super_r', 'Super_R'],
      ['Meta_L', 'Meta_L'],
      ['Meta_R', 'Meta_R'],
      ['Return', 'Return'],
      ['Escape', 'Escape'],
      ['BackSpace', 'BackSpace'],
      ['Page_Up', 'Page_Up'],
      ['page_up', 'Page_Up'],
      ['Page_Down', 'Page_Down'],
      ['page_down', 'Page_Down'],
      ['Prior', 'Prior'],
      ['Next', 'Next'],
      ['Caps_Lock', 'Caps_Lock'],
      ['caps_lock', 'Caps_Lock'],
      ['Num_Lock', 'Num_Lock'],
      ['Scroll_Lock', 'Scroll_Lock'],
      ['Print', 'Print'],
      ['Pause', 'Pause'],
      ['Menu', 'Menu'],
      ['KP_Enter', 'KP_Enter'],
      ['minus', 'minus'],
      ['plus', 'plus'],
      ['equal', 'equal'],
      ['slash', 'slash'],
    ];

    for (const [key, expected] of allowedLinuxKeys) {
      await runCase(`linux pressKey(${JSON.stringify(key)}) -> xdotool ['key', ${JSON.stringify(expected)}]`, async () => {
        resetCalls();
        await input.pressKey(key);
        const call = lastXdotoolSpawn();
        assert.deepStrictEqual(call.args, ['key', expected]);
      });
    }

    const allowedLinuxHotkeys = [
      [['ctrl', 'Return'], 'ctrl+Return'],
      [['ctrl', 'Escape'], 'ctrl+Escape'],
      [['ctrl', 'Page_Up'], 'ctrl+Page_Up'],
      [['ctrl', 'minus'], 'ctrl+minus'],
      [['ctrl', 'equal'], 'ctrl+equal'],
      [['alt', 'Menu'], 'alt+Menu'],
    ];

    for (const [keys, expected] of allowedLinuxHotkeys) {
      await runCase(`linux hotkey(${JSON.stringify(keys)}) -> xdotool ['key', ${JSON.stringify(expected)}]`, async () => {
        resetCalls();
        await input.hotkey(keys);
        const call = lastXdotoolSpawn();
        assert.deepStrictEqual(call.args, ['key', expected]);
      });
    }

    await runCase(`tools runTool press_key accepts Linux xdotool allowlisted key 'super'`, async () => {
      resetCalls();
      const res = await tools.runTool('press_key', { key: 'super' }, { screenshotDir: '/tmp' });
      assert.strictEqual(res.ok, true, `expected ok=true, got ${res.output}`);
      assert.deepStrictEqual(lastXdotoolSpawn().args, ['key', 'Super_L']);
    });

    const rejectedInputs = [
      '-x',
      '--',
      '-',
      '--help',
      '--clearmodifiers',
      '--delay=0',
      'super; id',
      'Return && whoami',
      'Escape | cat',
      'super$(id)',
      'Return`id`',
      'super > /tmp/x',
      'Page_Up\nid',
      'super a',
      'Return ',
      ' Escape',
      'ctrl+Super_L',
      'Super_L+a',
      'not_a_real_key',
      'XF86_Unknown',
      'hasOwnProperty',
      'valueOf',
      '__proto__',
    ];

    for (const bad of rejectedInputs) {
      await runCase(`linux pressKey rejects ${JSON.stringify(bad)}`, () =>
        expectRejectedBeforeRun(`linux pressKey(${JSON.stringify(bad)})`, () => input.pressKey(bad))
      );
      await runCase(`linux hotkey rejects ['ctrl', ${JSON.stringify(bad)}]`, () =>
        expectRejectedBeforeRun(`linux hotkey(['ctrl', ${JSON.stringify(bad)}])`, () => input.hotkey(['ctrl', bad]))
      );
    }

    await runCase(`linux hotkey still rejects ['super', 'l']`, () =>
      expectRejectedBeforeRun(`linux hotkey(['super', 'l'])`, () => input.hotkey(['super', 'l']))
    );
    await runCase(`linux hotkey rejects ['Super_L', 'l']`, () =>
      expectRejectedBeforeRun(`linux hotkey(['Super_L', 'l'])`, () => input.hotkey(['Super_L', 'l']))
    );
  });

  // Ensure Windows path rejects Linux-only xdotool keys and preserves existing mappings
  await withPlatform('win32', async () => {
    for (const linuxOnly of ['super', 'Super_L', 'Page_Up', 'Caps_Lock', 'Menu', 'minus', 'KP_Enter']) {
      await runCase(`win32 pressKey rejects Linux-only key ${JSON.stringify(linuxOnly)}`, () =>
        expectRejectedBeforeRun(`win32 pressKey(${JSON.stringify(linuxOnly)})`, () => input.pressKey(linuxOnly))
      );
    }

    await runCase(`win32 pressKey('Return') -> SendWait('{ENTER}')`, async () => {
      resetCalls();
      await input.pressKey('Return');
      assert.strictEqual(lastPsSendWait(), '{ENTER}');
    });

    await runCase(`win32 pressKey('Escape') -> SendWait('{ESC}')`, async () => {
      resetCalls();
      await input.pressKey('Escape');
      assert.strictEqual(lastPsSendWait(), '{ESC}');
    });
  });

  console.log(`\nSummary: ${failures === 0 ? 'ALL PASSED' : `${failures} FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
