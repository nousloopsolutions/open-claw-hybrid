const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { listWindows, focusWindow, closeWindow } = require('./dist/main/desktop/windows.js');

const ENV_KEYS = [
  'HC_TEST_WMCTRL_LOG',
  'HC_TEST_WMCTRL_LIST_STDOUT',
  'HC_TEST_WMCTRL_LIST_STDERR',
  'HC_TEST_WMCTRL_LIST_EXIT',
  'HC_TEST_WMCTRL_ACT_STDERR',
  'HC_TEST_WMCTRL_ACT_EXIT',
];

function createFakeWmctrl(binDir) {
  const wmctrlPath = path.join(binDir, 'wmctrl');
  const script = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const logFile = process.env.HC_TEST_WMCTRL_LOG;
if (logFile) fs.appendFileSync(logFile, JSON.stringify(args) + '\\n', 'utf8');
if (args[0] === '-l') {
  const err = process.env.HC_TEST_WMCTRL_LIST_STDERR || '';
  if (err) process.stderr.write(err);
  const code = Number(process.env.HC_TEST_WMCTRL_LIST_EXIT || '0');
  if (code === 0) process.stdout.write(process.env.HC_TEST_WMCTRL_LIST_STDOUT || '');
  process.exit(code);
}
const err = process.env.HC_TEST_WMCTRL_ACT_STDERR || '';
if (err) process.stderr.write(err);
process.exit(Number(process.env.HC_TEST_WMCTRL_ACT_EXIT || '0'));
`;
  fs.writeFileSync(wmctrlPath, script, 'utf8');
  fs.chmodSync(wmctrlPath, 0o755);
}

function readInvocations(logFile) {
  if (!fs.existsSync(logFile)) return [];
  const raw = fs.readFileSync(logFile, 'utf8').trim();
  if (!raw) return [];
  return raw.split('\n').map((line) => JSON.parse(line));
}

function resetLog(logFile) {
  fs.writeFileSync(logFile, '', 'utf8');
}

async function run() {
  if (process.platform === 'win32') {
    await assert.rejects(() => focusWindow({}), /No matching window found/);
    await assert.rejects(() => closeWindow({}), /No matching window found/);
    console.log('test-windows: skipped POSIX wmctrl cases on win32');
    return;
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hermesclaw-windows-test-'));
  const binDir = path.join(tmpRoot, 'bin');
  const logFile = path.join(tmpRoot, 'wmctrl-calls.jsonl');
  fs.mkdirSync(binDir, { recursive: true });
  createFakeWmctrl(binDir);

  const prevPath = process.env.PATH || '';
  const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

  process.env.PATH = `${binDir}${path.delimiter}${prevPath}`;
  process.env.HC_TEST_WMCTRL_LOG = logFile;
  let passed = 0;

  try {
    // 1. listWindows parses valid rows, handles desktop -1 and empty titles, and skips non-matching lines
    process.env.HC_TEST_WMCTRL_LIST_EXIT = '0';
    process.env.HC_TEST_WMCTRL_LIST_STDERR = '';
    process.env.HC_TEST_WMCTRL_LIST_STDOUT = [
      '0x02400003  0 4123  workstation HermesClaw Terminal: /tmp',
      '0x04a0001f -1 8812  workstation Notes - scratch.md',
      '0x00a00001  0 999   workstation',
      '0x09999999  0 workstation FourColumnNoPidLine',
      'malformed-line',
      '',
    ].join('\n');
    resetLog(logFile);
    const wins = await listWindows();
    assert.deepStrictEqual(wins, [
      { handle: '0x02400003', pid: '4123', name: 'workstation', title: 'HermesClaw Terminal: /tmp' },
      { handle: '0x04a0001f', pid: '8812', name: 'workstation', title: 'Notes - scratch.md' },
      { handle: '0x00a00001', pid: '999', name: 'workstation', title: '' },
    ]);
    assert.deepStrictEqual(readInvocations(logFile), [['-l']]);
    passed++;

    // 2. listWindows returns [] when stdout is empty
    process.env.HC_TEST_WMCTRL_LIST_STDOUT = '\n  \n';
    assert.deepStrictEqual(await listWindows(), []);
    passed++;

    // 3. listWindows reports stderr on non-zero exit, or fallback message when stderr is empty
    process.env.HC_TEST_WMCTRL_LIST_EXIT = '1';
    process.env.HC_TEST_WMCTRL_LIST_STDERR = 'Cannot open display';
    await assert.rejects(() => listWindows(), /Cannot open display/);

    process.env.HC_TEST_WMCTRL_LIST_EXIT = '127';
    process.env.HC_TEST_WMCTRL_LIST_STDERR = '';
    await assert.rejects(() => listWindows(), /wmctrl unavailable on this system/);
    passed++;

    // 4. focusWindow by explicit numeric handle runs wmctrl -i -a <handle> without listing windows
    process.env.HC_TEST_WMCTRL_ACT_EXIT = '0';
    process.env.HC_TEST_WMCTRL_ACT_STDERR = '';
    resetLog(logFile);
    const focusedByHandle = await focusWindow({ handle: 12345 });
    assert.strictEqual(focusedByHandle, 'Focused window 12345');
    assert.deepStrictEqual(readInvocations(logFile), [['-i', '-a', '12345']]);
    passed++;

    // 5. focusWindow by title resolves hex handle case-insensitively (0x02400003 -> 37748739)
    process.env.HC_TEST_WMCTRL_LIST_EXIT = '0';
    process.env.HC_TEST_WMCTRL_LIST_STDOUT = [
      '0x02400003  0 4123  workstation HermesClaw Terminal',
      '0x04a0001f  0 8812  workstation Notes',
    ].join('\n');
    resetLog(logFile);
    const focusedByTitle = await focusWindow({ title: 'terminal' });
    assert.strictEqual(focusedByTitle, 'Focused window 37748739');
    assert.deepStrictEqual(readInvocations(logFile), [['-l'], ['-i', '-a', '37748739']]);
    passed++;

    // 6. focusWindow prefers explicit handle over title
    resetLog(logFile);
    const focusedPrecedence = await focusWindow({ handle: 999, title: 'terminal' });
    assert.strictEqual(focusedPrecedence, 'Focused window 999');
    assert.deepStrictEqual(readInvocations(logFile), [['-i', '-a', '999']]);
    passed++;

    // 7. focusWindow rejects empty opts, unmatched title, and non-hex handles without calling wmctrl -i -a
    resetLog(logFile);
    await assert.rejects(() => focusWindow({}), /No matching window found/);
    await assert.rejects(() => focusWindow({ title: 'NonExistentWindow' }), /No matching window found/);
    process.env.HC_TEST_WMCTRL_LIST_STDOUT = 'not-hex  0 111  workstation BadHandleWindow';
    await assert.rejects(() => focusWindow({ title: 'BadHandleWindow' }), /No matching window found/);
    assert.deepStrictEqual(readInvocations(logFile), [['-l'], ['-l']]);
    passed++;

    // 8. focusWindow propagates wmctrl -i -a failure
    process.env.HC_TEST_WMCTRL_ACT_EXIT = '1';
    process.env.HC_TEST_WMCTRL_ACT_STDERR = 'wmctrl focus failed';
    await assert.rejects(() => focusWindow({ handle: 55 }), /wmctrl focus failed/);
    passed++;

    // 9. closeWindow by explicit handle and by title (0x04a0001f -> 77594655)
    process.env.HC_TEST_WMCTRL_ACT_EXIT = '0';
    process.env.HC_TEST_WMCTRL_ACT_STDERR = '';
    process.env.HC_TEST_WMCTRL_LIST_STDOUT = '0x04a0001f  0 8812  workstation Scratch Notes';
    resetLog(logFile);
    assert.strictEqual(await closeWindow({ handle: 67890 }), 'Closed window 67890');
    assert.strictEqual(await closeWindow({ title: 'NOTES' }), 'Closed window 77594655');
    assert.deepStrictEqual(readInvocations(logFile), [['-ic', '67890'], ['-l'], ['-ic', '77594655']]);
    passed++;

    // 10. closeWindow rejects missing/unmatched window and propagates wmctrl -ic failure
    resetLog(logFile);
    await assert.rejects(() => closeWindow({}), /No matching window found/);
    await assert.rejects(() => closeWindow({ title: 'MissingApp' }), /No matching window found/);
    assert.deepStrictEqual(readInvocations(logFile), [['-l']]);

    process.env.HC_TEST_WMCTRL_ACT_EXIT = '1';
    process.env.HC_TEST_WMCTRL_ACT_STDERR = 'wmctrl close failed';
    await assert.rejects(() => closeWindow({ handle: 67890 }), /wmctrl close failed/);
    passed++;

    console.log(`test-windows: ${passed} test groups passed`);
  } finally {
    process.env.PATH = prevPath;
    for (const k of ENV_KEYS) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
