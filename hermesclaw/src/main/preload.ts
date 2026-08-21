import { contextBridge, ipcRenderer, IpcRendererEvent } from 'electron';
import { AgentEvent, HermesBridge, Settings } from '../shared/protocol';

const Ch = {
  Event: 'agent:event',
  SettingsGet: 'settings:get',
  SettingsSet: 'settings:set',
  ListModels: 'providers:list-models',
  SessionsNew: 'sessions:new',
  SessionsList: 'sessions:list',
  SessionsLoad: 'sessions:load',
  ChatSend: 'chat:send',
  AgentStop: 'agent:stop',
  ApprovalResolve: 'approvals:resolve',
  WinMinimize: 'window:minimize',
  WinMaximize: 'window:maximize',
  WinClose: 'window:close',
  WinStateEvent: 'window:state',
} as const;

const bridge: HermesBridge = {
  getSettings: () => ipcRenderer.invoke(Ch.SettingsGet),
  saveSettings: (s: Settings) => ipcRenderer.invoke(Ch.SettingsSet, s),
  listModels: () => ipcRenderer.invoke(Ch.ListModels),
  newSession: () => ipcRenderer.invoke(Ch.SessionsNew),
  listSessions: () => ipcRenderer.invoke(Ch.SessionsList),
  loadSession: (id: string) => ipcRenderer.invoke(Ch.SessionsLoad, id),
  sendChat: (sessionId: string, text: string) => ipcRenderer.invoke(Ch.ChatSend, sessionId, text),
  stopAgent: (sessionId: string) => ipcRenderer.invoke(Ch.AgentStop, sessionId),
  resolveApproval: (id: string, approved: boolean) => ipcRenderer.invoke(Ch.ApprovalResolve, id, approved),
  minimizeWindow: () => ipcRenderer.send(Ch.WinMinimize),
  maximizeWindow: () => ipcRenderer.send(Ch.WinMaximize),
  closeWindow: () => ipcRenderer.send(Ch.WinClose),
  onMaximized: (cb: (maximized: boolean) => void) => {
    const listener = (_e: IpcRendererEvent, maximized: boolean) => cb(maximized);
    ipcRenderer.on(Ch.WinStateEvent, listener);
    return () => ipcRenderer.removeListener(Ch.WinStateEvent, listener);
  },
  onEvent: (cb: (ev: AgentEvent) => void) => {
    const listener = (_e: IpcRendererEvent, ev: AgentEvent) => cb(ev);
    ipcRenderer.on(Ch.Event, listener);
    return () => ipcRenderer.removeListener(Ch.Event, listener);
  },
};

contextBridge.exposeInMainWorld('hermes', bridge);
