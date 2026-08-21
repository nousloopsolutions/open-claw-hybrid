import { ChatMessage, ModelResponse, ToolDefinition, ToolCallRequest } from '../../shared/protocol';
import { safeJsonParse } from './ollama';

type Part =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

interface OpenAIMessage {
  role: string;
  content: string | Part[];
  images?: never;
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

async function errorText(res: Response): Promise<string> {
  let body = '';
  try {
    body = await res.text();
  } catch {}
  return `HTTP ${res.status} ${res.statusText}${body ? `: ${body.slice(0, 500)}` : ''}`;
}

export class OpenAICompatProvider {
  readonly id = 'openai';
  private toolsBroken = false;

  constructor(
    private baseUrl: string,
    private apiKey: string,
    private model: string,
    private temperature: number,
    private thinking: boolean
  ) {}

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey) h.Authorization = `Bearer ${this.apiKey}`;
    return h;
  }

  async listModels(): Promise<string[]> {
    try {
      const res = await fetch(`${this.baseUrl}/models`, { headers: this.headers() });
      if (!res.ok) return [];
      const data = (await res.json()) as { data?: { id?: string }[] };
      return (data.data ?? []).map((m) => m.id ?? '').filter(Boolean);
    } catch {
      return [];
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

    let res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
      signal,
    });

    if (!res.ok && useTools) {
      const text = await res.text().catch(() => '');
      if (/tool/i.test(text)) {
        this.toolsBroken = true;
        delete body.tools;
        delete body.tool_choice;
        res = await fetch(`${this.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: this.headers(),
          body: JSON.stringify(body),
          signal,
        });
      }
    }
    if (!res.ok) throw new Error(`LLM ${await errorText(res)}`);

    const data = (await res.json()) as {
      choices?: { message?: OpenAIMessage & { reasoning?: string } }[];
    };
    const msg = data.choices?.[0]?.message;
    if (!msg) throw new Error('LLM returned no message');
    const toolCalls: ToolCallRequest[] = (msg.tool_calls ?? []).map((tc) => ({
      id: tc.id || `openai_${Date.now()}`,
      name: tc.function.name,
      arguments: safeJsonParse(tc.function.arguments || '{}'),
    }));
    return {
      content: typeof msg.content === 'string' ? msg.content : '',
      reasoning: msg.reasoning_content || msg.reasoning || undefined,
      toolCalls,
    };
  }
}
