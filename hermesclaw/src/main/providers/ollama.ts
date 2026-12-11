import { ChatMessage, ModelResponse, ToolDefinition, ToolCallRequest } from '../../shared/protocol';
import {
  ProviderLimits,
  createRequestScope,
  fetchWithTransientRetry,
  formatErrorText,
  isPlainObject,
  parseJsonObject,
  readBoundedText,
  resolveLimits,
} from './http';

export function safeJsonParse(text: string): Record<string, unknown> {
  try {
    const v = JSON.parse(text);
    return isPlainObject(v) ? v : {};
  } catch {
    return {};
  }
}

interface OllamaMessage {
  role: string;
  content?: string;
  images?: string[];
  thinking?: string;
  tool_calls?: { function: { name: string; arguments: unknown } }[];
}

function toOllama(m: ChatMessage): OllamaMessage {
  const out: OllamaMessage = { role: m.role, content: m.content ?? '' };
  if (m.images && m.images.length) out.images = m.images;
  if (m.toolCalls && m.toolCalls.length) {
    out.tool_calls = m.toolCalls.map((tc) => ({
      function: { name: tc.name, arguments: tc.arguments ?? {} },
    }));
  }
  return out;
}

export class OllamaProvider {
  readonly id = 'ollama';
  private limits: Required<ProviderLimits>;

  constructor(
    private baseUrl: string,
    private model: string,
    private temperature: number,
    private thinking: boolean,
    limits?: ProviderLimits
  ) {
    this.limits = resolveLimits(limits);
  }

  async listModels(): Promise<string[]> {
    const scope = createRequestScope(this.limits.listTimeoutMs);
    try {
      const res = await fetchWithTransientRetry(
        `${this.baseUrl}/api/tags`,
        () => ({}),
        scope,
        this.limits
      );
      if (!res.ok) throw new Error(await formatErrorText(res, this.limits.maxErrorBytes, scope.signal));
      const raw = await readBoundedText(res, this.limits.maxResponseBytes, scope.signal);
      const data = parseJsonObject(raw, 'Ollama /api/tags');
      if (typeof data.error === 'string' && data.error) {
        throw new Error(data.error);
      }
      if (data.models !== undefined && !Array.isArray(data.models)) {
        throw new Error('Ollama /api/tags returned invalid models field');
      }
      return (Array.isArray(data.models) ? data.models : [])
        .map((m) => (isPlainObject(m) && typeof m.name === 'string' ? m.name : ''))
        .filter(Boolean);
    } catch (e) {
      throw new Error(`Cannot reach Ollama at ${this.baseUrl} — is it running? (${e instanceof Error ? e.message : e})`);
    } finally {
      scope.cleanup();
    }
  }

  async chat(messages: ChatMessage[], tools: ToolDefinition[], signal?: AbortSignal): Promise<ModelResponse> {
    const body: Record<string, unknown> = {
      model: this.model,
      messages: messages.map(toOllama),
      stream: false,
      options: { temperature: this.temperature },
    };
    if (tools.length) {
      body.tools = tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }
    if (this.thinking) body.think = true;

    const scope = createRequestScope(this.limits.chatTimeoutMs, signal);
    const payload = JSON.stringify(body);
    try {
      const res = await fetchWithTransientRetry(
        `${this.baseUrl}/api/chat`,
        () => ({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: payload,
        }),
        scope,
        this.limits
      );
      if (!res.ok) throw new Error(`Ollama ${await formatErrorText(res, this.limits.maxErrorBytes, scope.signal)}`);

      const raw = await readBoundedText(res, this.limits.maxResponseBytes, scope.signal);
      const data = parseJsonObject(raw, 'Ollama');
      if (typeof data.error === 'string' && data.error) {
        throw new Error(`Ollama error: ${data.error}`);
      }
      if (!isPlainObject(data.message)) {
        throw new Error('Ollama returned no message');
      }
      const msg = data.message;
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
          id: `ollama_${Date.now()}_${i}`,
          name,
          arguments: args,
        });
      }

      return {
        content: typeof msg.content === 'string' ? msg.content : '',
        reasoning: typeof msg.thinking === 'string' && msg.thinking ? msg.thinking : undefined,
        toolCalls,
      };
    } finally {
      scope.cleanup();
    }
  }
}
