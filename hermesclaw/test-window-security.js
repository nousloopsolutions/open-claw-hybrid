const assert = require('assert');
const fs = require('fs');
const path = require('path');

const {
  HARDENED_WEB_PREFERENCES,
  buildWebPreferences,
  getAppEntryUrl,
  isAllowedNavigationUrl,
  handleWindowOpen,
  createWillNavigateHandler,
  isTrustedIpcSenderFrame,
  guardIpcHandle,
  guardIpcOn,
} = require('./dist/main/windowSecurity.js');

function run() {
  // 1. WebPreferences hardening
  assert.deepStrictEqual(HARDENED_WEB_PREFERENCES, {
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
  });
  const prefs = buildWebPreferences('/app/dist/main/preload.js');
  assert.strictEqual(prefs.preload, '/app/dist/main/preload.js');
  assert.strictEqual(prefs.contextIsolation, true);
  assert.strictEqual(prefs.nodeIntegration, false);
  assert.strictEqual(prefs.sandbox, true);

  // 2. Navigation URL checks (file:// must validate resolved path, not .origin === 'null')
  const appEntryPath = path.resolve(__dirname, 'src', 'renderer', 'index.html');
  const appEntryUrl = getAppEntryUrl(appEntryPath);
  assert.ok(appEntryUrl.startsWith('file://'));

  assert.strictEqual(isAllowedNavigationUrl(appEntryUrl, appEntryUrl), true);
  assert.strictEqual(isAllowedNavigationUrl(`${appEntryUrl}?reload=1#top`, appEntryUrl), true);
  assert.strictEqual(isAllowedNavigationUrl(`${appEntryUrl}/`, appEntryUrl), false);

  const otherFileUrl = getAppEntryUrl(path.resolve(__dirname, 'src', 'renderer', 'other.html'));
  const traversalFileUrl = new URL('../package.json', appEntryUrl).href;
  assert.strictEqual(isAllowedNavigationUrl(otherFileUrl, appEntryUrl), false);
  assert.strictEqual(isAllowedNavigationUrl(traversalFileUrl, appEntryUrl), false);
  assert.strictEqual(isAllowedNavigationUrl('file:///tmp/evil.html', appEntryUrl), false);
  assert.strictEqual(isAllowedNavigationUrl('file://evil-host/share/index.html', appEntryUrl), false);
  assert.strictEqual(isAllowedNavigationUrl('https://example.com', appEntryUrl), false);
  assert.strictEqual(isAllowedNavigationUrl('http://127.0.0.1:8080', appEntryUrl), false);
  assert.strictEqual(isAllowedNavigationUrl('javascript:alert(1)', appEntryUrl), false);
  assert.strictEqual(isAllowedNavigationUrl('data:text/html,<h1>x</h1>', appEntryUrl), false);
  assert.strictEqual(isAllowedNavigationUrl('about:blank', appEntryUrl), false);
  assert.strictEqual(isAllowedNavigationUrl('not-a-url', appEntryUrl), false);
  assert.strictEqual(isAllowedNavigationUrl('', appEntryUrl), false);

  // win32 case-insensitive drive/path check & trailing-slash rejection
  assert.strictEqual(
    isAllowedNavigationUrl('file:///c:/Hermes/src/renderer/index.html', 'file:///C:/hermes/src/renderer/index.html', 'win32'),
    true
  );
  assert.strictEqual(
    isAllowedNavigationUrl('file:///c:/Hermes/src/renderer/index.html?a=1#b', 'file:///C:/hermes/src/renderer/index.html', 'win32'),
    true
  );
  assert.strictEqual(
    isAllowedNavigationUrl('file:///c:/Hermes/src/renderer/index.html/', 'file:///C:/hermes/src/renderer/index.html', 'win32'),
    false
  );
  assert.strictEqual(
    isAllowedNavigationUrl('file:///c:/Hermes/src/renderer/index.html\\', 'file:///C:/hermes/src/renderer/index.html', 'win32'),
    false
  );
  assert.strictEqual(
    isAllowedNavigationUrl('file:///c:/Hermes/src/renderer/evil.html', 'file:///C:/hermes/src/renderer/index.html', 'win32'),
    false
  );

  // http(s) origin checks & userinfo rejection (if an http/https entry URL is ever tested)
  assert.strictEqual(
    isAllowedNavigationUrl('http://127.0.0.1:5173/chat?x=1', 'http://127.0.0.1:5173/index.html'),
    true
  );
  assert.strictEqual(
    isAllowedNavigationUrl('http://localhost:5173/@user?email=a@b.com#@top', 'http://localhost:5173/index.html'),
    true
  );
  assert.strictEqual(
    isAllowedNavigationUrl('http://user@localhost:5173/', 'http://localhost:5173/index.html'),
    false
  );
  assert.strictEqual(
    isAllowedNavigationUrl('http://evil.com:80@localhost:5173/', 'http://localhost:5173/index.html'),
    false
  );
  assert.strictEqual(
    isAllowedNavigationUrl('http://@localhost:5173/', 'http://localhost:5173/index.html'),
    false
  );
  assert.strictEqual(
    isAllowedNavigationUrl('http://:@localhost:5173/', 'http://localhost:5173/index.html'),
    false
  );
  assert.strictEqual(
    isAllowedNavigationUrl('http:@localhost:5173/', 'http://localhost:5173/index.html'),
    false
  );
  assert.strictEqual(
    isAllowedNavigationUrl('http://localhost:5173/index.html', 'http://user@localhost:5173/index.html'),
    false
  );
  assert.strictEqual(
    isAllowedNavigationUrl('http://127.0.0.1:9999/index.html', 'http://127.0.0.1:5173/index.html'),
    false
  );
  assert.strictEqual(
    isAllowedNavigationUrl('https://127.0.0.1:5173/index.html', 'http://127.0.0.1:5173/index.html'),
    false
  );

  // 3. setWindowOpenHandler always denies
  assert.deepStrictEqual(handleWindowOpen({ url: 'https://example.com' }), { action: 'deny' });
  assert.deepStrictEqual(handleWindowOpen({ url: 'about:blank' }), { action: 'deny' });

  // 4. will-navigate / will-redirect handler across Electron argument shapes
  const willNavigate = createWillNavigateHandler(appEntryUrl);
  let prevented = false;
  willNavigate({ preventDefault: () => { prevented = true; } }, appEntryUrl);
  assert.strictEqual(prevented, false);

  prevented = false;
  willNavigate({ preventDefault: () => { prevented = true; } }, { url: appEntryUrl });
  assert.strictEqual(prevented, false);

  for (const blocked of ['https://example.com', otherFileUrl, 'javascript:alert(1)', '']) {
    prevented = false;
    willNavigate({ preventDefault: () => { prevented = true; } }, blocked);
    assert.strictEqual(prevented, true, `expected block for ${blocked}`);

    prevented = false;
    willNavigate({ url: blocked, preventDefault: () => { prevented = true; } });
    assert.strictEqual(prevented, true, `expected details block for ${blocked}`);
  }

  // 5. IPC senderFrame validation
  const mainFrame = { url: appEntryUrl };
  const subFrame = { url: appEntryUrl };
  const webContents = { mainFrame, isDestroyed: () => false };
  const otherWebContents = { mainFrame: { url: appEntryUrl }, isDestroyed: () => false };
  const destroyedWebContents = { mainFrame, isDestroyed: () => true };

  const validEvent = { sender: webContents, senderFrame: mainFrame };
  assert.strictEqual(isTrustedIpcSenderFrame(validEvent, appEntryUrl, () => webContents), true);

  assert.strictEqual(isTrustedIpcSenderFrame(null, appEntryUrl, () => webContents), false);
  assert.strictEqual(isTrustedIpcSenderFrame(undefined, appEntryUrl, () => webContents), false);
  assert.strictEqual(isTrustedIpcSenderFrame({ sender: webContents, senderFrame: null }, appEntryUrl, () => webContents), false);
  assert.strictEqual(isTrustedIpcSenderFrame({ sender: { mainFrame: null }, senderFrame: mainFrame }, appEntryUrl, () => webContents), false);
  assert.strictEqual(isTrustedIpcSenderFrame({ sender: webContents, senderFrame: subFrame }, appEntryUrl, () => webContents), false);
  assert.strictEqual(isTrustedIpcSenderFrame(validEvent, appEntryUrl, () => otherWebContents), false);
  assert.strictEqual(isTrustedIpcSenderFrame(validEvent, appEntryUrl, () => destroyedWebContents), false);
  assert.strictEqual(isTrustedIpcSenderFrame(validEvent, appEntryUrl, () => null), false);

  const offOriginFrame = { url: 'https://evil.example/' };
  const offOriginEvent = {
    sender: { mainFrame: offOriginFrame, isDestroyed: () => false },
    senderFrame: offOriginFrame,
  };
  assert.strictEqual(
    isTrustedIpcSenderFrame(offOriginEvent, appEntryUrl, () => offOriginEvent.sender),
    false
  );

  // 6. guardIpcHandle & guardIpcOn
  let handleCalls = 0;
  const guardedHandle = guardIpcHandle(
    (_ev, value) => {
      handleCalls++;
      return value + 1;
    },
    appEntryUrl,
    () => webContents
  );
  assert.strictEqual(guardedHandle(validEvent, 41), 42);
  assert.strictEqual(handleCalls, 1);

  assert.throws(
    () => guardedHandle({ sender: webContents, senderFrame: subFrame }, 41),
    /Blocked IPC invocation from untrusted frame/
  );
  assert.strictEqual(handleCalls, 1);

  let onCalls = 0;
  const guardedOn = guardIpcOn(
    () => {
      onCalls++;
    },
    appEntryUrl,
    () => webContents
  );
  guardedOn(validEvent);
  assert.strictEqual(onCalls, 1);
  assert.doesNotThrow(() => guardedOn({ sender: webContents, senderFrame: null }));
  assert.strictEqual(onCalls, 1);

  // 7. Static wiring verification in main.ts & preload.ts
  const mainTs = fs.readFileSync(path.join(__dirname, 'src', 'main', 'main.ts'), 'utf8');
  assert.ok(/buildWebPreferences\(/.test(mainTs), 'main.ts must use buildWebPreferences');
  assert.ok(/setWindowOpenHandler\(\s*handleWindowOpen\s*\)/.test(mainTs), 'main.ts must setWindowOpenHandler');
  assert.ok(/\.on\(\s*['"]will-navigate['"]/.test(mainTs), 'main.ts must register will-navigate');
  assert.ok(/\.on\(\s*['"]will-redirect['"]/.test(mainTs), 'main.ts must register will-redirect');
  assert.ok(/\.on\(\s*['"]will-frame-navigate['"]/.test(mainTs), 'main.ts must register will-frame-navigate');

  const rawHandleMatches = mainTs.match(/ipcMain\.handle\s*\(/g) || [];
  const rawOnMatches = mainTs.match(/ipcMain\.on\s*\(/g) || [];
  assert.strictEqual(rawHandleMatches.length, 1, 'only handleTrusted wrapper may call ipcMain.handle');
  assert.strictEqual(rawOnMatches.length, 1, 'only onTrusted wrapper may call ipcMain.on');

  const trustedHandleMatches = mainTs.match(/\bhandleTrusted\s*\(/g) || [];
  const trustedOnMatches = mainTs.match(/\bonTrusted\s*\(/g) || [];
  assert.strictEqual(trustedHandleMatches.length, 9, 'all 9 ipcMain.handle registrations must use handleTrusted');
  assert.strictEqual(trustedOnMatches.length, 3, 'all 3 ipcMain.on registrations must use onTrusted');

  console.log('test-window-security: ALL CHECKS PASSED');
}

run();
