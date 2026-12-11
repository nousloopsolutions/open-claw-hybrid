import { ChatMessage, ModelResponse, ToolDefinition, ToolCallRequest } from '../../shared/protocol';
import {
  ProviderLimits,
  createRequestScope,
  fetchWithTransientRetry,
  formatErrorText,
  isPlainObject,
  parseJsonObject,
  readBoundedPrefix,
  readBoundedText,
  resolveLimits,
} from './http';
import { safeJsonParse } from './ollama';

type Part =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

interface OpenAIMessage {
  role: string;
  content: string | Part[];
  reasoning_content?: string;
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
  name?: string;
}

function toOpenAI(m: ChatMessage): OpenAIMessage {
  if (m.role === 'tool') {
    return { role: 'tool', content: m.content ?? '', tool_call_id: m.toolCallId ?? '', name: m.name };
  }
  if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length) {
    return {
      role: 'assistant',
      content: m.content || '',
      tool_calls: m.toolCalls.map((tc) => ({
        id: tc.id,
        type: 'function' as const,
        function: { name: tc.name, arguments: JSON.stringify(tc.arguments ?? {}) },
      })),
    };
  }
  if (m.images && m.images.length) {
    const parts: Part[] = [];
    if (m.content) parts.push({ type: 'text', text: m.content });
    for (const img of m.images) parts.push({ type: 'image_url', image_url: { url: `data:image/png;base64,${img}` } });
    return { role: m.role, content: parts };
  }
  return { role: m.role, content: m.content ?? '' };
}

function isToolFallbackStatus(status: number): boolean {
  return status === 400 || status === 404 || status === 422 || status === 500;
}

export class OpenAICompatProvider {
  readonly id = 'openai';
  private toolsBroken = false;
  private limits: Required<ProviderLimits>;

  constructor(
    private baseUrl: string,
    private apiKey: string,
    private model: string,
    private temperature: number,
    private thinking: boolean,
    limits?: ProviderLimits
  ) {
    this.limits = resolveLimits(limits);
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey) h.Authorization = `Bearer ${this.apiKey}`;
    return h;
  }

  async listModels(): Promise<string[]> {
    const scope = createRequestScope(this.limits.listTimeoutMs);
    try {
      const res = await fetchWithTransientRetry(
        `${this.baseUrl}/models`,
        () => ({ headers: this.headers() }),
        scope,
        this.limits
      );
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return [];
      }
      const raw = await readBoundedText(res, this.limits.maxResponseBytes, scope.signal);
      const data = parseJsonObject(raw, 'OpenAI /models');
      if (!Array.isArray(data.data)) return [];
      return data.data
        .map((m) => (isPlainObject(m) && typeof m.id === 'string' ? m.id : ''))
        .filter(Boolean);
    } catch {
      return [];
    } finally {
      scope.cleanup();
    }
  }

  async chat(messages: ChatMessage[], tools: ToolDefinition[], signal?: AbortSignal): Promise<ModelResponse> {
    const useTools = tools.length > 0 && !this.toolsBroken;
    const body: Record<string, unknown> = {
      model: this.model,
      messages: messages.map(toOpenAI),
      temperature: this.temperature,
    };
    if (useTools) {
      body.tools = tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
      body.tool_choice = 'auto';
    }

    const scope = createRequestScope(this.limits.chatTimeoutMs, signal);
    try {
      const initialPayload = JSON.stringify(body);
      let res = await fetchWithTransientRetry(
        `${this.baseUrl}/chat/completions`,
        () => ({
          method: 'POST',
          headers: this.headers(),
          body: initialPayload,
        }),
        scope,
        this.limits
      );

      if (!res.ok) {
        const errBody = await readBoundedPrefix(res, this.limits.maxErrorBytes, scope.signal);
        if (useTools && isToolFallbackStatus(res.status) && /tool/i.test(errBody)) {
          this.toolsBroken = true;
          delete body.tools;
          delete body.tool_choice;
          const fallbackPayload = JSON.stringify(body);
          res = await fetchWithTransientRetry(
            `${this.baseUrl}/chat/completions`,
            () => ({
              method: 'POST',
              headers: this.headers(),
              body: fallbackPayload,
            }),
            scope,
            this.limits
          );
          if (!res.ok) {
            throw new Error(`LLM ${await formatErrorText(res, this.limits.maxErrorBytes, scope.signal)}`);
          }
        } else {
          throw new Error(
            `LLM HTTP ${res.status} ${res.statusText}${errBody ? `: ${errBody.slice(0, 500)}` : ''}`
          );
        }
      }

      const raw = await readBoundedText(res, this.limits.maxResponseBytes, scope.signal);
      const data = parseJsonObject(raw, 'LLM');
      if (isPlainObject(data.error) && typeof data.error.message === 'string' && data.error.message) {
        throw new Error(`LLM error: ${data.error.message}`);
      }
      if (typeof data.error === 'string' && data.error) {
        throw new Error(`LLM error: ${data.error}`);
      }
      const firstChoice = Array.isArray(data.choices) ? data.choices[0] : undefined;
      const msg = isPlainObject(firstChoice) && isPlainObject(firstChoice.message) ? firstChoice.message : undefined;
      if (!msg) throw new Error('LLM returned no message');

      const rawCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      const toolCalls: ToolCallRequest[] = [];
      for (let i = 0; i < rawCalls.length; i++) {
        const tc = rawCalls[i];
        if (!isPlainObject(tc) || !isPlainObject(tc.function)) continue;
        const name = typeof tc.function.name === 'string' ? tc.function.name : '';
        if (!name) continue;
        const rawArgs = tc.function.arguments;
        const args =
          typeof rawArgs === 'string'
            ? safeJsonParse(rawArgs)
            : isPlainObject(rawArgs)
              ? rawArgs
              : {};
        toolCalls.push({
          id: typeof tc.id === 'string' && tc.id ? tc.id : `openai_${Date.now()}_${i}`,
          name,
          arguments: args,
        });
      }

      const reasoning =
        typeof msg.reasoning_content === 'string' && msg.reasoning_content
          ? msg.reasoning_content
          : typeof msg.reasoning === 'string' && msg.reasoning
            ? msg.reasoning
            : undefined;

      return {
        content: typeof msg.content === 'string' ? msg.content : '',
        reasoning,
        toolCalls,
      };
    } finally {
      scope.cleanup();
    }
  }
}
