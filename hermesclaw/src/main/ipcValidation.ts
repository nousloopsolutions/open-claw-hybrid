import { ApprovalMode, ProviderId, Settings } from '../shared/protocol';

export const MAX_SESSION_ID_LENGTH = 64;
export const MAX_APPROVAL_ID_LENGTH = 64;
export const MAX_CHAT_TEXT_LENGTH = 65536;
export const MAX_URL_LENGTH = 2048;
export const MAX_API_KEY_LENGTH = 4096;
export const MAX_MODEL_LENGTH = 256;
export const MIN_TEMPERATURE = 0;
export const MAX_TEMPERATURE = 2;
export const MIN_MAX_STEPS = 1;
export const MAX_MAX_STEPS = 100;

const SESSION_ID_RE = /^s_\d+_[a-z0-9]+$/;
const APPROVAL_ID_RE = /^[A-Za-z0-9_-]+$/;
const CONTROL_CHARS_RE = /[\0\r\n]/;

const PROVIDER_IDS = new Set<ProviderId>(['ollama', 'openai']);
const APPROVAL_MODES = new Set<ApprovalMode>(['auto', 'confirm', 'readonly']);
const ALLOWED_SETTINGS_KEYS = new Set<string>([
  'providerId',
  'ollamaUrl',
  'openaiBaseUrl',
  'apiKey',
  'model',
  'temperature',
  'maxSteps',
  'approvalMode',
  'thinking',
]);

export function validateSessionId(id: unknown): string {
  if (typeof id !== 'string' || id.length === 0 || id.length > MAX_SESSION_ID_LENGTH || !SESSION_ID_RE.test(id)) {
    throw new Error('Invalid session id');
  }
  return id;
}

export function validateApprovalId(id: unknown): string {
  if (typeof id !== 'string' || id.length === 0 || id.length > MAX_APPROVAL_ID_LENGTH || !APPROVAL_ID_RE.test(id)) {
    throw new Error('Invalid approval id');
  }
  return id;
}

export function validateBoolean(value: unknown, label = 'boolean'): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

export function validateChatText(text: unknown): string {
  if (typeof text !== 'string' || text.includes('\0')) {
    throw new Error('Invalid message text');
  }
  if (text.length > MAX_CHAT_TEXT_LENGTH) {
    throw new Error(`Message too long (max ${MAX_CHAT_TEXT_LENGTH} characters)`);
  }
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error('Empty message');
  }
  return trimmed;
}

function validateBoundedString(value: unknown, label: string, maxLen: number): string {
  if (typeof value !== 'string' || CONTROL_CHARS_RE.test(value)) {
    throw new Error(`Invalid ${label}`);
  }
  if (value.length > maxLen) {
    throw new Error(`${label} too long (max ${maxLen} characters)`);
  }
  return value;
}

function validateHttpUrl(value: unknown, label: string): string {
  const str = validateBoundedString(value, label, MAX_URL_LENGTH);
  const trimmed = str.trim();
  if (trimmed.length === 0) {
    return str;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${label}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid ${label} protocol`);
  }
  return str;
}

export function validateSettingsPatch(input: unknown): Partial<Settings> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error('Invalid settings payload');
  }
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) {
    throw new Error('Invalid settings payload');
  }
  if (Object.getOwnPropertySymbols(input).length > 0) {
    throw new Error('Invalid settings keys');
  }

  const keys = Object.getOwnPropertyNames(input);
  for (const key of keys) {
    if (!ALLOWED_SETTINGS_KEYS.has(key)) {
      throw new Error(`Invalid settings key: ${key}`);
    }
  }

  const src = input as Record<string, unknown>;
  const patch: Partial<Settings> = {};

  if (Object.prototype.hasOwnProperty.call(src, 'providerId')) {
    if (typeof src.providerId !== 'string' || !PROVIDER_IDS.has(src.providerId as ProviderId)) {
      throw new Error('Invalid providerId');
    }
    patch.providerId = src.providerId as ProviderId;
  }

  if (Object.prototype.hasOwnProperty.call(src, 'ollamaUrl')) {
    patch.ollamaUrl = validateHttpUrl(src.ollamaUrl, 'ollamaUrl');
  }

  if (Object.prototype.hasOwnProperty.call(src, 'openaiBaseUrl')) {
    patch.openaiBaseUrl = validateHttpUrl(src.openaiBaseUrl, 'openaiBaseUrl');
  }

  if (Object.prototype.hasOwnProperty.call(src, 'apiKey')) {
    patch.apiKey = validateBoundedString(src.apiKey, 'apiKey', MAX_API_KEY_LENGTH);
  }

  if (Object.prototype.hasOwnProperty.call(src, 'model')) {
    patch.model = validateBoundedString(src.model, 'model', MAX_MODEL_LENGTH);
  }

  if (Object.prototype.hasOwnProperty.call(src, 'temperature')) {
    const t = src.temperature;
    if (typeof t !== 'number' || !Number.isFinite(t) || t < MIN_TEMPERATURE || t > MAX_TEMPERATURE) {
      throw new Error(`Invalid temperature (expected ${MIN_TEMPERATURE}..${MAX_TEMPERATURE})`);
    }
    patch.temperature = t;
  }

  if (Object.prototype.hasOwnProperty.call(src, 'maxSteps')) {
    const m = src.maxSteps;
    if (typeof m !== 'number' || !Number.isInteger(m) || m < MIN_MAX_STEPS || m > MAX_MAX_STEPS) {
      throw new Error(`Invalid maxSteps (expected integer ${MIN_MAX_STEPS}..${MAX_MAX_STEPS})`);
    }
    patch.maxSteps = m;
  }

  if (Object.prototype.hasOwnProperty.call(src, 'approvalMode')) {
    if (typeof src.approvalMode !== 'string' || !APPROVAL_MODES.has(src.approvalMode as ApprovalMode)) {
      throw new Error('Invalid approvalMode');
    }
    patch.approvalMode = src.approvalMode as ApprovalMode;
  }

  if (Object.prototype.hasOwnProperty.call(src, 'thinking')) {
    patch.thinking = validateBoolean(src.thinking, 'thinking');
  }

  return patch;
}
