import { app, BrowserWindow, ipcMain, IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import * as path from 'path';
import { AgentEvent, Ch, Settings } from '../shared/protocol';
import { AgentRunner } from './agent/runner';
import { createProvider } from './providers';
import { SessionStore } from './sessions';
import { loadSettings, saveSettings } from './store';
import {
  buildWebPreferences,
  createWillNavigateHandler,
  getAppEntryUrl,
  guardIpcHandle,
  guardIpcOn,
  handleWindowOpen,
} from './windowSecurity';

let win: BrowserWindow | null = null;
let settings: Settings;
let store: SessionStore;
const runners = new Map<string, AgentRunner>();

function emit(ev: AgentEvent): void {
  if (win && !win.isDestroyed()) win.webContents.send(Ch.Event, ev);
}

function runnerFor(sessionId: string): AgentRunner {
  let runner = runners.get(sessionId);
  if (!runner) {
    runner = new AgentRunner({
      sessionId,
      getSettings: () => settings,
      emit,
      screenshotDir: path.join(app.getPath('userData'), 'screenshots'),
    });
    runners.set(sessionId, runner);
  }
  return runner;
}

async function persistRunner(sessionId: string, title?: string): Promise<void> {
  const runner = runners.get(sessionId);
  if (!runner) return;
  await store.saveMessages(sessionId, runner.history, title).catch(() => {});
}

function getRendererEntryPath(): string {
  return path.join(app.getAppPath(), 'src/renderer/index.html');
}

function getExpectedWebContents() {
  return win && !win.isDestroyed() ? win.webContents : null;
}

function registerIpc(): void {
  const appEntryUrl = getAppEntryUrl(getRendererEntryPath());
  function handleTrusted<TArgs extends unknown[], TResult>(
    channel: string,
    handler: (event: IpcMainInvokeEvent, ...args: TArgs) => TResult | Promise<TResult>
  ): void {
    ipcMain.handle(channel, guardIpcHandle(handler, appEntryUrl, getExpectedWebContents));
  }
  function onTrusted<TArgs extends unknown[]>(
    channel: string,
    handler: (event: IpcMainEvent, ...args: TArgs) => void
  ): void {
    ipcMain.on(channel, guardIpcOn(handler, appEntryUrl, getExpectedWebContents));
  }

  handleTrusted(Ch.SettingsGet, () => settings);

  handleTrusted(Ch.SettingsSet, async (_e, s: Partial<Settings>) => {
    settings = { ...settings, ...s };
    await saveSettings(settings);
    return settings;
  });

  handleTrusted(Ch.ListModels, async () => {
    try {
      return await createProvider(settings).listModels();
    } catch (e) {
      throw new Error(e instanceof Error ? e.message : String(e));
    }
  });

  handleTrusted(Ch.SessionsNew, () => store.create());
  handleTrusted(Ch.SessionsList, () => store.list());
  handleTrusted(Ch.SessionsLoad, (_e, id: string) => store.load(id));

  handleTrusted(Ch.ChatSend, async (_e, sessionId: string, text: string) => {
    const trimmed = text.trim();
    if (!trimmed) throw new Error('Empty message');
    const runner = runnerFor(sessionId);
    if (runner.isRunning) throw new Error('Agent is already running in this session');
    const meta = await store.load(sessionId);
    if (!meta) throw new Error('Session not found');
    const title = !meta.meta.title || meta.meta.title === 'New session' ? trimmed.slice(0, 48) : undefined;
    await persistRunner(sessionId, title);
    void runner
      .turn(trimmed)
      .then(() => persistRunner(sessionId))
      .catch(() => persistRunner(sessionId));
  });

  handleTrusted(Ch.AgentStop, (_e, sessionId: string) => {
    runners.get(sessionId)?.stop();
  });

  handleTrusted(Ch.ApprovalResolve, (_e, id: string, approved: boolean) => {
    for (const runner of runners.values()) {
      if (runner.hasApproval(id)) {
        runner.resolveApproval(id, approved);
        break;
      }
    }
  });

  onTrusted(Ch.WinMinimize, () => win?.minimize());
  onTrusted(Ch.WinMaximize, () => {
    if (win?.isMaximized()) win.unmaximize();
    else win?.maximize();
  });
  onTrusted(Ch.WinClose, () => win?.close());
}

function createWindow(): void {
  const entryPath = getRendererEntryPath();
  const willNavigate = createWillNavigateHandler(getAppEntryUrl(entryPath));
  win = new BrowserWindow({
    width: 1500,
    height: 940,
    minWidth: 1080,
    minHeight: 680,
    backgroundColor: '#202020',
    title: 'HermesClaw',
    frame: false,
    show: false,
    icon: path.join(app.getAppPath(), 'build', 'icon.ico'),
    webPreferences: buildWebPreferences(path.join(__dirname, 'preload.js')),
  });
  win.webContents.setWindowOpenHandler(handleWindowOpen);
  win.webContents.on('will-navigate', willNavigate);
  win.webContents.on('will-redirect', willNavigate);
  win.webContents.on('will-frame-navigate', willNavigate);
  win.once('ready-to-show', () => win?.show());
  void win.loadFile(entryPath);
  win.on('maximize', () => win?.webContents.send(Ch.WinStateEvent, true));
  win.on('unmaximize', () => win?.webContents.send(Ch.WinStateEvent, false));
  win.on('closed', () => {
    win = null;
  });
}

app.whenReady().then(async () => {
  settings = await loadSettings();
  store = new SessionStore(path.join(app.getPath('userData'), 'sessions'));
  await store.ensureDir();
  registerIpc();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  for (const r of runners.values()) r.stop();
  app.quit();
});
