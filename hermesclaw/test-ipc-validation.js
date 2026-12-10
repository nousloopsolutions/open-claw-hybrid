const assert = require('assert');
const fs = require('fs');
const http = require('http');
const Module = require('module');
const os = require('os');
const path = require('path');

async function run() {
  const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-ipc-test-'));
  const handleHandlers = new Map();
  const onHandlers = new Map();

  let maximized = false;
  const fakeWin = {
    isDestroyed: () => false,
    isMaximized: () => maximized,
    minimize: () => {},
    maximize: () => {
      maximized = true;
    },
    unmaximize: () => {
      maximized = false;
    },
    close: () => {},
    once: () => {},
    on: () => {},
    loadFile: () => Promise.resolve(),
    show: () => {},
    webContents: {
      send: () => {},
    },
  };

  class FakeBrowserWindow {
    constructor() {
      return fakeWin;
    }
    static getAllWindows() {
      return [fakeWin];
    }
  }

  const fakeElectron = {
    app: {
      getPath: (name) => {
        if (name === 'userData') return tmpUserData;
        return tmpUserData;
      },
      getAppPath: () => __dirname,
      whenReady: () => Promise.resolve(),
      on: () => {},
      quit: () => {},
    },
    BrowserWindow: FakeBrowserWindow,
    ipcMain: {
      handle: (channel, fn) => {
        handleHandlers.set(channel, fn);
      },
      on: (channel, fn) => {
        onHandlers.set(channel, fn);
      },
    },
    desktopCapturer: {},
    screen: {},
  };

  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return fakeElectron;
    return origLoad.call(this, request, parent, isMain);
  };

  // Start a tiny mock OpenAI server so valid chat:send turns complete cleanly without external network.
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/v1/models') {
        res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }));
        return;
      }
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'Mock reply.' } }],
        })
      );
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    require('./dist/main/main.js');
    // Allow app.whenReady().then(...) to finish registering IPC handlers
    for (let i = 0; i < 20 && handleHandlers.size < 9; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const expectedHandleChannels = [
      'settings:get',
      'settings:set',
      'providers:list-models',
      'sessions:new',
      'sessions:list',
      'sessions:load',
      'chat:send',
      'agent:stop',
      'approvals:resolve',
    ];
    const expectedOnChannels = ['window:minimize', 'window:maximize', 'window:close'];

    for (const ch of expectedHandleChannels) {
      assert.ok(handleHandlers.has(ch), `Missing ipcMain.handle registration for ${ch}`);
    }
    for (const ch of expectedOnChannels) {
      assert.ok(onHandlers.has(ch), `Missing ipcMain.on registration for ${ch}`);
    }

    const invoke = (ch, ...args) => handleHandlers.get(ch)({}, ...args);
    const sendOn = (ch, ...args) => onHandlers.get(ch)({}, ...args);

    const failures = [];
    async function expectRejects(label, fn, pattern) {
      try {
        await fn();
        failures.push(`${label}: expected rejection/throw, but succeeded`);
      } catch (err) {
        if (pattern) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!pattern.test(msg)) {
            failures.push(`${label}: threw "${msg}", expected ${pattern}`);
          }
        }
      }
    }

    // --- 1. Valid input pass-through tests ---
    const initialSettings = await invoke('settings:get');
    assert.strictEqual(typeof initialSettings, 'object');
    assert.strictEqual(initialSettings.providerId, 'ollama');

    const updatedSettings = await invoke('settings:set', {
      providerId: 'openai',
      openaiBaseUrl: `http://127.0.0.1:${port}/v1`,
      ollamaUrl: 'http://127.0.0.1:11434',
      apiKey: 'sk-valid-key',
      model: 'mock-model',
      temperature: 0.5,
      maxSteps: 10,
      approvalMode: 'confirm',
      thinking: false,
    });
    assert.strictEqual(updatedSettings.providerId, 'openai');
    assert.strictEqual(updatedSettings.model, 'mock-model');
    assert.strictEqual(updatedSettings.temperature, 0.5);
    assert.strictEqual(updatedSettings.maxSteps, 10);
    assert.strictEqual(updatedSettings.thinking, false);

    // Boundary valid settings values
    const boundarySettings = await invoke('settings:set', {});
    assert.strictEqual(boundarySettings.model, 'mock-model');
    await invoke('settings:set', { ollamaUrl: '', temperature: 0, maxSteps: 1 });
    await invoke('settings:set', { temperature: 2, maxSteps: 100 });
    await invoke('settings:set', {
      ollamaUrl: 'http://127.0.0.1:11434',
      temperature: 0.5,
      maxSteps: 10,
    });

    const models = await invoke('providers:list-models');
    assert.deepStrictEqual(models, ['mock-model']);

    const created = await invoke('sessions:new');
    assert.ok(created && typeof created.id === 'string' && /^s_\d+_[a-z0-9]+$/.test(created.id));

    const listed = await invoke('sessions:list');
    assert.ok(Array.isArray(listed) && listed.some((s) => s.id === created.id));

    const loaded = await invoke('sessions:load', created.id);
    assert.ok(loaded && loaded.meta && loaded.meta.id === created.id);

    await invoke('chat:send', created.id, 'Hello agent');
    await new Promise((r) => setTimeout(r, 80));

    await invoke('agent:stop', created.id);
    await invoke('approvals:resolve', '123e4567-e89b-12d3-a456-426614174000', true);
    sendOn('window:minimize');
    sendOn('window:maximize');
    sendOn('window:close');

    // --- 2. settings:set gap tests ---
    const settingsBeforeBad = await invoke('settings:get');
    const badSettingsPayloads = [
      ['null', null],
      ['undefined', undefined],
      ['string', 'bad'],
      ['number', 42],
      ['array', ['ollama']],
      ['unknown-key', { unknownField: 'evil' }],
      ['symbol-key', { [Symbol('evil')]: 1 }],
      ['non-plain-date', new Date()],
      ['non-plain-proto', Object.create({ providerId: 'openai' })],
      ['undefined-prop-value', { model: undefined }],
      ['proto-pollution', JSON.parse('{"__proto__":{"polluted":true}}')],
      ['constructor-key', { constructor: { prototype: { polluted: true } } }],
      ['invalid-providerId', { providerId: 'anthropic' }],
      ['nonstring-providerId', { providerId: 123 }],
      ['invalid-approvalMode', { approvalMode: 'yolo' }],
      ['nonboolean-thinking', { thinking: 'true' }],
      ['nonnumber-temperature', { temperature: '0.5' }],
      ['nan-temperature', { temperature: NaN }],
      ['inf-temperature', { temperature: Infinity }],
      ['negative-temperature', { temperature: -0.1 }],
      ['overmax-temperature', { temperature: 2.5 }],
      ['zero-maxSteps', { maxSteps: 0 }],
      ['float-maxSteps', { maxSteps: 5.5 }],
      ['overmax-maxSteps', { maxSteps: 101 }],
      ['nan-maxSteps', { maxSteps: NaN }],
      ['bad-ollamaUrl-scheme', { ollamaUrl: 'javascript:alert(1)' }],
      ['malformed-ollamaUrl', { ollamaUrl: 'not-a-url' }],
      ['bad-openaiBaseUrl-scheme', { openaiBaseUrl: 'file:///etc/passwd' }],
      ['crlf-apiKey', { apiKey: 'sk-1\r\nX-Test: 1' }],
      ['nul-apiKey', { apiKey: 'sk-1\0' }],
      ['nonstring-model', { model: 999 }],
      ['oversized-apiKey', { apiKey: 'a'.repeat(5000) }],
      ['oversized-model', { model: 'm'.repeat(1000) }],
      ['oversized-ollamaUrl', { ollamaUrl: 'http://127.0.0.1:11434/' + 'a'.repeat(3000) }],
      ['oversized-openaiBaseUrl', { openaiBaseUrl: 'http://127.0.0.1:8080/' + 'a'.repeat(3000) }],
    ];

    for (const [label, payload] of badSettingsPayloads) {
      await expectRejects(`settings:set(${label})`, () => invoke('settings:set', payload));
    }

    if ({}.polluted !== undefined) {
      failures.push('Object.prototype was polluted');
    }
    const settingsAfterBad = await invoke('settings:get');
    try {
      assert.deepStrictEqual(settingsAfterBad, settingsBeforeBad);
    } catch {
      failures.push('settings:set mutated settings after rejected calls');
    }

    // --- 3. sessions:load gap tests ---
    const badSessionIds = [
      ['null', null],
      ['undefined', undefined],
      ['number', 123],
      ['coercible-object', { toString: () => created.id }],
      ['dotdot-traversal', '../settings'],
      ['absolute-path', '/tmp/evil'],
      ['null-byte', `${created.id}\0`],
      ['oversized-id', `s_1_${'a'.repeat(200)}`],
    ];
    for (const [label, badId] of badSessionIds) {
      await expectRejects(`sessions:load(${label})`, () => invoke('sessions:load', badId));
    }

    // --- 4. chat:send gap tests ---
    for (const [label, badId] of badSessionIds) {
      await expectRejects(
        `chat:send(sessionId=${label})`,
        () => invoke('chat:send', badId, 'hello'),
        /Invalid session id/i
      );
    }
    const badTexts = [
      ['null', null],
      ['undefined', undefined],
      ['number', 123],
      ['spoofed-trim-object', { trim: () => 'hello' }],
      ['whitespace-only', '   \n\t  '],
      ['nul-byte-text', 'hello\0world'],
      ['oversized-text', 'x'.repeat(65537)],
    ];
    for (const [label, badText] of badTexts) {
      await expectRejects(
        `chat:send(text=${label})`,
        () => invoke('chat:send', created.id, badText),
        /Invalid message text|Message too long|Empty message/i
      );
    }

    // --- 5. agent:stop gap tests ---
    for (const [label, badId] of badSessionIds) {
      await expectRejects(`agent:stop(${label})`, () => invoke('agent:stop', badId));
    }

    // --- 6. approvals:resolve gap tests ---
    const badApprovalIds = [
      ['null', null],
      ['undefined', undefined],
      ['number', 123],
      ['empty', ''],
      ['traversal', '../evil'],
      ['null-byte', 'abc\0'],
      ['oversized', 'a'.repeat(200)],
    ];
    for (const [label, badId] of badApprovalIds) {
      await expectRejects(`approvals:resolve(id=${label})`, () => invoke('approvals:resolve', badId, true));
    }
    const badApprovedValues = ['false', 'true', 1, 0, null, undefined, {}];
    for (const badApproved of badApprovedValues) {
      await expectRejects(
        `approvals:resolve(approved=${JSON.stringify(badApproved)})`,
        () => invoke('approvals:resolve', '123e4567-e89b-12d3-a456-426614174000', badApproved)
      );
    }

    if (failures.length > 0) {
      console.error(`IPC VALIDATION FAILURES (${failures.length}):`);
      for (const f of failures) console.error(' - ' + f);
      process.exitCode = 1;
    } else {
      console.log('test-ipc-validation: ALL CHECKS PASSED');
    }
  } finally {
    Module._load = origLoad;
    server.close();
    fs.rmSync(tmpUserData, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
