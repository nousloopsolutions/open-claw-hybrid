import { app, BrowserWindow, ipcMain } from 'electron';
import * as path from 'path';
import { AgentEvent, Ch, Settings } from '../shared/protocol';
import { AgentRunner } from './agent/runner';
import {
  validateApprovalId,
  validateBoolean,
  validateChatText,
  validateSessionId,
  validateSettingsPatch,
} from './ipcValidation';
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
  validateSessionId(sessionId);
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
    const patch = validateSettingsPatch(s);
    settings = { ...settings, ...patch };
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
  ipcMain.handle(Ch.SessionsLoad, (_e, id: string) => store.load(validateSessionId(id)));

  ipcMain.handle(Ch.ChatSend, async (_e, sessionId: string, text: string) => {
    const validSessionId = validateSessionId(sessionId);
    const trimmed = validateChatText(text);
    if (runners.get(validSessionId)?.isRunning) throw new Error('Agent is already running in this session');
    const meta = await store.load(validSessionId);
    if (!meta) throw new Error('Session not found');
    const runner = runnerFor(validSessionId);
    if (runner.isRunning) throw new Error('Agent is already running in this session');
    const title = !meta.meta.title || meta.meta.title === 'New session' ? trimmed.slice(0, 48) : undefined;
    await persistRunner(validSessionId, title);
    void runner
      .turn(trimmed)
      .then(() => persistRunner(validSessionId))
      .catch(() => persistRunner(validSessionId));
  });

  ipcMain.handle(Ch.AgentStop, (_e, sessionId: string) => {
    runners.get(validateSessionId(sessionId))?.stop();
  });

  ipcMain.handle(Ch.ApprovalResolve, (_e, id: string, approved: boolean) => {
    const validId = validateApprovalId(id);
    const validApproved = validateBoolean(approved, 'approval decision');
    for (const runner of runners.values()) {
      if (runner.hasApproval(validId)) {
        runner.resolveApproval(validId, validApproved);
        break;
      }
    }
  });

  ipcMain.on(Ch.WinMinimize, () => win?.minimize());
  ipcMain.on(Ch.WinMaximize, () => {
    if (win?.isMaximized()) win.unmaximize();
    else win?.maximize();
  });
  ipcMain.on(Ch.WinClose, () => win?.close());
}

function createWindow(): void {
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
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.once('ready-to-show', () => win?.show());
  void win.loadFile(path.join(app.getAppPath(), 'src/renderer/index.html'));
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
