export type Role = 'system' | 'user' | 'assistant' | 'tool';

export interface ToolCallRequest {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ChatMessage {
  role: Role;
  content: string;
  images?: string[];
  toolCalls?: ToolCallRequest[];
  toolCallId?: string;
  name?: string;
  reasoning?: string;
}

export type DangerLevel = 'safe' | 'actuating';

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  danger: DangerLevel;
}

export interface ToolResult {
  ok: boolean;
  output: string;
  imageBase64?: string;
}

export interface ModelResponse {
  content: string;
  reasoning?: string;
  toolCalls: ToolCallRequest[];
}

export interface LLMProvider {
  readonly id: string;
  listModels(): Promise<string[]>;
  chat(messages: ChatMessage[], tools: ToolDefinition[], signal?: AbortSignal): Promise<ModelResponse>;
}

export type ProviderId = 'ollama' | 'openai';
export type ApprovalMode = 'auto' | 'confirm' | 'readonly';

export interface Settings {
  providerId: ProviderId;
  ollamaUrl: string;
  openaiBaseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxSteps: number;
  approvalMode: ApprovalMode;
  thinking: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  providerId: 'ollama',
  ollamaUrl: 'http://127.0.0.1:11434',
  openaiBaseUrl: 'http://127.0.0.1:8080/v1',
  apiKey: '',
  model: '',
  temperature: 0.6,
  maxSteps: 24,
  approvalMode: 'confirm',
  thinking: true,
};

export interface PendingApproval {
  id: string;
  sessionId: string;
  tool: string;
  argsPreview: string;
}

export type AgentEvent =
  | { type: 'step'; sessionId: string; step: number; maxSteps: number }
  | { type: 'assistant-message'; sessionId: string; content: string; reasoning?: string }
  | { type: 'tool-call'; sessionId: string; call: ToolCallRequest; danger: DangerLevel }
  | { type: 'tool-result'; sessionId: string; callId: string; name: string; result: ToolResult }
  | { type: 'approval-request'; sessionId: string; approval: PendingApproval }
  | { type: 'status'; sessionId: string; status: 'running' | 'idle' | 'stopped' | 'error' | 'done'; detail?: string };

export interface SessionMeta {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
}

export const Ch = {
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

export interface HermesBridge {
  getSettings(): Promise<Settings>;
  saveSettings(s: Settings): Promise<Settings>;
  listModels(): Promise<string[]>;
  newSession(): Promise<SessionMeta>;
  listSessions(): Promise<SessionMeta[]>;
  loadSession(id: string): Promise<{ meta: SessionMeta; messages: ChatMessage[] }>;
  sendChat(sessionId: string, text: string): Promise<void>;
  stopAgent(sessionId: string): Promise<void>;
  resolveApproval(id: string, approved: boolean): Promise<void>;
  minimizeWindow(): void;
  maximizeWindow(): void;
  closeWindow(): void;
  onMaximized(cb: (maximized: boolean) => void): () => void;
  onEvent(cb: (ev: AgentEvent) => void): () => void;
}
