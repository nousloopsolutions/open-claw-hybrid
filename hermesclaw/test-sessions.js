const fs = require('fs');
const os = require('os');
const path = require('path');
const { isValidSessionId, SessionStore } = require('./dist/main/sessions.js');

const VALID_ID_RE = /^s_\d+_[a-z0-9]+$/;

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hermesclaw-sessions-'));
  const sessionDir = path.join(tmpRoot, 'sessions');
  fs.mkdirSync(sessionDir, { recursive: true });

  const outsideTraversal = path.join(tmpRoot, 'x.json');
  const outsideAbsoluteBase = path.join(tmpRoot, 'abs-x');
  const outsideAbsoluteFile = `${outsideAbsoluteBase}.json`;
  const outsideValidSuffix = path.join(tmpRoot, 's_1_abc.json');
  const nestedPosixAbs = path.join(sessionDir, 'tmp', 'evil.json');
  fs.mkdirSync(path.dirname(nestedPosixAbs), { recursive: true });

  const sentinel = (label) =>
    JSON.stringify({
      id: label,
      title: `sentinel:${label}`,
      createdAt: 1000,
      updatedAt: 1000,
      messages: [{ role: 'user', content: `SECRET_${label}` }],
    });

  const sentinelContents = new Map([
    [outsideTraversal, sentinel('traversal')],
    [outsideAbsoluteFile, sentinel('absolute')],
    [outsideValidSuffix, sentinel('valid-suffix-traversal')],
    [nestedPosixAbs, sentinel('nested-abs')],
  ]);

  for (const [filePath, body] of sentinelContents.entries()) {
    fs.writeFileSync(filePath, body, 'utf8');
  }

  // Pre-seed a valid session file with s_<digits>_<alnum> format
  const validPresetId = 's_1700000000000_ab12cd';
  fs.writeFileSync(
    path.join(sessionDir, `${validPresetId}.json`),
    JSON.stringify({
      id: validPresetId,
      title: 'Preset session',
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
      messages: [{ role: 'user', content: 'hello preset' }],
    }),
    'utf8'
  );

  // Poisoned files inside sessionDir to verify list()/load() reject them
  fs.writeFileSync(
    path.join(sessionDir, 'evil.json'),
    JSON.stringify({
      id: '../x',
      title: 'evil',
      createdAt: 1,
      updatedAt: 9999999999999,
      messages: [],
    }),
    'utf8'
  );
  const tamperedIdFile = path.join(sessionDir, 's_999_tamper.json');
  const tamperedIdBody = JSON.stringify({
    id: '../x',
    title: 'tamper',
    createdAt: 1,
    updatedAt: 9999999999999,
    messages: [],
  });
  fs.writeFileSync(tamperedIdFile, tamperedIdBody, 'utf8');

  const origReadFile = fs.promises.readFile;
  const origWriteFile = fs.promises.writeFile;
  const origUnlink = fs.promises.unlink;
  const fsCalls = [];

  fs.promises.readFile = async (...args) => {
    fsCalls.push({ op: 'readFile', target: args[0] });
    return origReadFile.apply(fs.promises, args);
  };
  fs.promises.writeFile = async (...args) => {
    fsCalls.push({ op: 'writeFile', target: args[0] });
    return origWriteFile.apply(fs.promises, args);
  };
  fs.promises.unlink = async (...args) => {
    fsCalls.push({ op: 'unlink', target: args[0] });
    return origUnlink.apply(fs.promises, args);
  };

  const failures = [];
  const check = (name, cond, detail) => {
    if (!cond) {
      failures.push(`${name}: ${detail}`);
    }
  };

  try {
    const store = new SessionStore(sessionDir);

    // 0. isValidSessionId helper checks
    check('isValidSessionId valid', isValidSessionId('s_1_a') === true, 'expected true');
    check('isValidSessionId traversal', isValidSessionId('../x') === false, 'expected false');
    check('isValidSessionId abs', isValidSessionId('/tmp/evil') === false, 'expected false');
    check('isValidSessionId null-byte', isValidSessionId('s_1_abc\0') === false, 'expected false');
    check('isValidSessionId uppercase', isValidSessionId('S_1_ABC') === false, 'expected false');

    // 1. Valid created session ID
    const created = await store.create();
    check('create() id format', VALID_ID_RE.test(created.id), `got ${JSON.stringify(created.id)}`);
    const loadedCreated = await store.load(created.id);
    check('load(created.id)', Boolean(loadedCreated && loadedCreated.meta.id === created.id), 'expected loaded session');
    const savedCreated = await store.saveMessages(
      created.id,
      [{ role: 'user', content: 'valid turn' }],
      'Valid Chat'
    );
    check(
      'saveMessages(created.id)',
      Boolean(savedCreated && savedCreated.messageCount === 1 && savedCreated.title === 'Valid Chat'),
      'expected saved metadata'
    );
    const reloadedCreated = await store.load(created.id);
    check(
      'reload(created.id)',
      Boolean(reloadedCreated && reloadedCreated.messages.length === 1 && reloadedCreated.messages[0].content === 'valid turn'),
      'expected persisted message'
    );

    // 2. Valid preset s_<digits>_<alnum> ID (including via relative SessionStore dir)
    const relStore = new SessionStore(path.relative(process.cwd(), sessionDir));
    const loadedPreset = await relStore.load(validPresetId);
    check(
      'load(validPresetId)',
      Boolean(loadedPreset && loadedPreset.messages.length === 1 && loadedPreset.messages[0].content === 'hello preset'),
      'expected preset session'
    );
    const savedPreset = await relStore.saveMessages(
      validPresetId,
      [{ role: 'user', content: 'updated preset' }],
      'Updated Preset'
    );
    check(
      'saveMessages(validPresetId)',
      Boolean(savedPreset && savedPreset.messageCount === 1 && savedPreset.title === 'Updated Preset'),
      'expected preset save'
    );

    // 3. Invalid IDs across load and saveMessages (must reject & never touch fs)
    const invalidCases = [
      ['dotdot-traversal', '../x'],
      ['absolute-resolved', outsideAbsoluteBase],
      ['absolute-tmp', '/tmp/evil'],
      ['null-byte', 's_1_abc\0'],
      ['traversal-valid-suffix', '../s_1_abc'],
      ['nested-traversal', 's_1_abc/../x'],
      ['backslash-traversal', '..\\x'],
      ['uppercase-alnum', 'S_1_ABC'],
      ['json-extension', 's_1_abc.json'],
      ['empty-string', ''],
      ['missing-suffix', 's_1_'],
      ['non-string-null', null],
      ['non-string-coercible', { toString: () => 's_1_abc' }],
    ];

    for (const [label, badId] of invalidCases) {
      fsCalls.length = 0;
      let loadedBad = 'UNSET';
      let loadThrew = false;
      try {
        loadedBad = await store.load(badId);
      } catch {
        loadThrew = true;
      }
      check(
        `load(${label}) rejected`,
        !loadThrew && loadedBad === null,
        `expected null, got ${loadThrew ? 'THREW' : JSON.stringify(loadedBad)}`
      );
      check(
        `load(${label}) no fs calls`,
        fsCalls.length === 0,
        `expected 0 fs calls, got ${JSON.stringify(fsCalls)}`
      );

      fsCalls.length = 0;
      let savedBad = 'UNSET';
      let saveThrew = false;
      try {
        savedBad = await store.saveMessages(badId, [{ role: 'user', content: 'OVERWRITTEN' }], 'Pwned');
      } catch {
        saveThrew = true;
      }
      check(
        `saveMessages(${label}) rejected`,
        !saveThrew && savedBad === null,
        `expected null, got ${saveThrew ? 'THREW' : JSON.stringify(savedBad)}`
      );
      check(
        `saveMessages(${label}) no fs calls`,
        fsCalls.length === 0,
        `expected 0 fs calls, got ${JSON.stringify(fsCalls)}`
      );
    }

    // 4. Verify external sentinel files were not overwritten
    for (const [filePath, expectedBody] of sentinelContents.entries()) {
      const actualBody = fs.readFileSync(filePath, 'utf8');
      check(
        `sentinel unchanged (${path.basename(filePath)})`,
        actualBody === expectedBody,
        `file was modified: ${actualBody}`
      );
    }

    // 5. Verify tampered-id session file is rejected by load(), saveMessages(), and list()
    check('load(s_999_tamper) rejected', (await store.load('s_999_tamper')) === null, 'expected null');
    check(
      'saveMessages(s_999_tamper) rejected',
      (await store.saveMessages('s_999_tamper', [{ role: 'user', content: 'x' }])) === null,
      'expected null'
    );
    check(
      'tampered-id file unchanged',
      fs.readFileSync(tamperedIdFile, 'utf8') === tamperedIdBody,
      'tampered file was modified'
    );

    const listed = await store.list();
    const listedIds = listed.map((m) => m.id);
    check(
      'list() contains only valid IDs',
      listedIds.every((id) => VALID_ID_RE.test(id)) &&
        listedIds.includes(created.id) &&
        listedIds.includes(validPresetId) &&
        !listedIds.includes('../x'),
      `unexpected listed ids: ${JSON.stringify(listedIds)}`
    );

    if (failures.length > 0) {
      console.error('FAILURES (' + failures.length + '):');
      for (const f of failures) console.error(' - ' + f);
      process.exitCode = 1;
    } else {
      console.log('test-sessions passed:', {
        createdId: created.id,
        validPresetId,
        invalidCasesTested: invalidCases.length,
        listedIds,
      });
    }
  } finally {
    fs.promises.readFile = origReadFile;
    fs.promises.writeFile = origWriteFile;
    fs.promises.unlink = origUnlink;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
