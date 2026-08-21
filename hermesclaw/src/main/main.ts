import { app, BrowserWindow, ipcMain } from 'electron';
import * as path from 'path';
import { AgentEvent, Ch, Settings } from '../shared/protocol';
import { AgentRunner } from './agent/runner';
import { createProvider } from './providers';
import { SessionStore } from './sessions';
import { loadSettings, saveSettings } from './store';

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

function registerIpc(): void {
  ipcMain.handle(Ch.SettingsGet, () => settings);

  ipcMain.handle(Ch.SettingsSet, async (_e, s: Partial<Settings>) => {
    settings = { ...settings, ...s };
    await saveSettings(settings);
    return settings;
  });

  ipcMain.handle(Ch.ListModels, async () => {
    try {
      return await createProvider(settings).listModels();
    } catch (e) {
      throw new Error(e instanceof Error ? e.message : String(e));
    }
  });

  ipcMain.handle(Ch.SessionsNew, () => store.create());
  ipcMain.handle(Ch.SessionsList, () => store.list());
  ipcMain.handle(Ch.SessionsLoad, (_e, id: string) => store.load(id));

  ipcMain.handle(Ch.ChatSend, async (_e, sessionId: string, text: string) => {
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

  ipcMain.handle(Ch.AgentStop, (_e, sessionId: string) => {
    runners.get(sessionId)?.stop();
  });

  ipcMain.handle(Ch.ApprovalResolve, (_e, id: string, approved: boolean) => {
    for (const runner of runners.values()) {
      if (runner.hasApproval(id)) {
        runner.resolveApproval(id, approved);
        break;
      }
    }
  });
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1500,
    height: 940,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: '#0b0e14',
    title: 'HermesClaw',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  void win.loadFile(path.join(app.getAppPath(), 'src/renderer/index.html'));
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
