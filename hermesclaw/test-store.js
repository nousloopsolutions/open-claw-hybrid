const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let activeUserDataDir = '';
const electronId = require.resolve('electron');
const originalElectronCache = require.cache[electronId];

require.cache[electronId] = {
  id: electronId,
  filename: electronId,
  loaded: true,
  exports: {
    app: {
      getPath(name) {
        assert.strictEqual(name, 'userData');
        return activeUserDataDir;
      },
    },
  },
};

const { loadSettings, saveSettings } = require('./dist/main/store.js');
const { DEFAULT_SETTINGS } = require('./dist/shared/protocol.js');

async function run() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hermesclaw-store-test-'));
  let passed = 0;

  try {
    // 1. Missing directory / settings.json falls back to a fresh copy of DEFAULT_SETTINGS
    activeUserDataDir = path.join(tmpRoot, 'missing-dir');
    const defaultsCopy = await loadSettings();
    assert.deepStrictEqual(defaultsCopy, DEFAULT_SETTINGS);
    defaultsCopy.approvalMode = 'auto';
    defaultsCopy.apiKey = 'mutated-local-copy';
    assert.strictEqual(DEFAULT_SETTINGS.approvalMode, 'confirm');
    assert.strictEqual(DEFAULT_SETTINGS.apiKey, '');
    passed++;

    // 2. saveSettings creates nested userData directory and round-trips formatted JSON
    activeUserDataDir = path.join(tmpRoot, 'nested', 'userData');
    const customSettings = {
      providerId: 'openai',
      ollamaUrl: 'http://127.0.0.1:11435',
      openaiBaseUrl: 'http://127.0.0.1:8090/v1',
      apiKey: 'hermes-test-placeholder-token',
      model: 'qwen3:8b',
      temperature: 0.25,
      maxSteps: 12,
      approvalMode: 'readonly',
      thinking: false,
    };
    await saveSettings(customSettings);
    const savedPath = path.join(activeUserDataDir, 'settings.json');
    const rawSaved = fs.readFileSync(savedPath, 'utf8');
    assert.strictEqual(rawSaved, JSON.stringify(customSettings, null, 2));
    const reloaded = await loadSettings();
    assert.deepStrictEqual(reloaded, customSettings);
    passed++;

    // 3. Partial settings.json merges over DEFAULT_SETTINGS
    activeUserDataDir = path.join(tmpRoot, 'partial-dir');
    fs.mkdirSync(activeUserDataDir, { recursive: true });
    fs.writeFileSync(
      path.join(activeUserDataDir, 'settings.json'),
      JSON.stringify({ approvalMode: 'auto', maxSteps: 40, apiKey: 'partial-placeholder' }),
      'utf8'
    );
    const merged = await loadSettings();
    assert.deepStrictEqual(merged, {
      ...DEFAULT_SETTINGS,
      approvalMode: 'auto',
      maxSteps: 40,
      apiKey: 'partial-placeholder',
    });
    passed++;

    // 4. Malformed JSON and JSON null recover safely to DEFAULT_SETTINGS
    activeUserDataDir = path.join(tmpRoot, 'corrupt-dir');
    fs.mkdirSync(activeUserDataDir, { recursive: true });
    fs.writeFileSync(path.join(activeUserDataDir, 'settings.json'), '{not-valid-json', 'utf8');
    assert.deepStrictEqual(await loadSettings(), DEFAULT_SETTINGS);
    fs.writeFileSync(path.join(activeUserDataDir, 'settings.json'), 'null', 'utf8');
    assert.deepStrictEqual(await loadSettings(), DEFAULT_SETTINGS);
    passed++;

    // 5. Unreadable settings.json (directory collision) recovers safely to DEFAULT_SETTINGS
    activeUserDataDir = path.join(tmpRoot, 'eisdir-dir');
    fs.mkdirSync(path.join(activeUserDataDir, 'settings.json'), { recursive: true });
    assert.deepStrictEqual(await loadSettings(), DEFAULT_SETTINGS);
    passed++;

    // 6. Overwriting existing settings replaces previous keys cleanly
    activeUserDataDir = path.join(tmpRoot, 'overwrite-dir');
    await saveSettings({ ...DEFAULT_SETTINGS, approvalMode: 'auto', apiKey: 'placeholder-v1' });
    await saveSettings({ ...DEFAULT_SETTINGS, approvalMode: 'confirm', apiKey: '' });
    const afterOverwrite = await loadSettings();
    assert.strictEqual(afterOverwrite.approvalMode, 'confirm');
    assert.strictEqual(afterOverwrite.apiKey, '');
    passed++;

    // 7. saveSettings surfaces filesystem write failures instead of swallowing them
    const blockingFile = path.join(tmpRoot, 'blocking-file');
    fs.writeFileSync(blockingFile, 'not a directory', 'utf8');
    activeUserDataDir = path.join(blockingFile, 'nested');
    await assert.rejects(() => saveSettings(DEFAULT_SETTINGS));
    passed++;

    console.log(`test-store: ${passed} test groups passed`);
  } finally {
    if (originalElectronCache) require.cache[electronId] = originalElectronCache;
    else delete require.cache[electronId];
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
