import { ChatMessage, ModelResponse, ToolDefinition, ToolCallRequest } from '../../shared/protocol';
import {
  ProviderLimits,
  createRequestScope,
  formatErrorText,
  readBoundedText,
  resolveLimits,
} from './http';

export type { ProviderLimits } from './http';

export function safeJsonParse(text: string): Record<string, unknown> {
  try {
    const v = JSON.parse(text);
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};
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
      const res = await fetch(`${this.baseUrl}/api/tags`, { signal: scope.signal });
      if (!res.ok) throw new Error(await formatErrorText(res, this.limits.maxErrorBytes));
      const raw = await readBoundedText(res, this.limits.maxResponseBytes);
      const data = JSON.parse(raw) as { models?: { name?: string }[] };
      return (data.models ?? []).map((m) => m.name ?? '').filter(Boolean);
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
    try {
      const res = await fetch(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: scope.signal,
      });
      if (!res.ok) throw new Error(`Ollama ${await formatErrorText(res, this.limits.maxErrorBytes)}`);

      const raw = await readBoundedText(res, this.limits.maxResponseBytes);
      const data = JSON.parse(raw) as { message?: OllamaMessage };
      const msg: OllamaMessage = data.message ?? { role: 'assistant', content: '' };
      const toolCalls: ToolCallRequest[] = (msg.tool_calls ?? []).map((tc, i) => ({
        id: `ollama_${Date.now()}_${i}`,
        name: tc.function?.name ?? '',
        arguments:
          typeof tc.function?.arguments === 'string'
            ? safeJsonParse(tc.function.arguments)
            : ((tc.function?.arguments as Record<string, unknown>) ?? {}),
      }));

      return {
        content: msg.content ?? '',
        reasoning: (msg.thinking || undefined) as string | undefined,
        toolCalls: toolCalls.filter((tc) => tc.name),
      };
    } finally {
      scope.cleanup();
    }
  }
}
