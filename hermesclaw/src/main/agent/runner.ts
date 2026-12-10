import { randomUUID } from 'crypto';
import {
  AgentEvent,
  ApprovalMode,
  ChatMessage,
  ModelResponse,
  PendingApproval,
  Settings,
  ToolCallRequest,
  ToolDefinition,
  ToolResult,
} from '../../shared/protocol';
import { createProvider } from '../providers';
import { getToolDef, getToolDefs, runTool } from '../desktop/tools';
import { buildSystemPrompt } from './prompts';

const APPROVAL_TIMEOUT_MS = 300000;
const DEFAULT_MAX_HISTORY_MESSAGES = 200;
const DEFAULT_MAX_HISTORY_IMAGES = 4;
const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 65536;

export interface RunnerDeps {
  sessionId: string;
  getSettings(): Settings;
  emit(ev: AgentEvent): void;
  screenshotDir: string;
  maxHistoryMessages?: number;
  maxHistoryImages?: number;
  maxToolOutputChars?: number;
}

export class AgentRunner {
  private messages: ChatMessage[] = [];
  private running = false;
  private controllers = new Set<AbortController>();
  private pendingApprovals = new Map<string, { resolve: (approved: boolean) => void; timer: ReturnType<typeof setTimeout> }>();

  constructor(private deps: RunnerDeps) {}

  get history(): ChatMessage[] {
    return this.messages;
  }

  get isRunning(): boolean {
    return this.running;
  }

  stop(): void {
    for (const c of this.controllers) c.abort();
    for (const [id, entry] of this.pendingApprovals) {
      this.pendingApprovals.delete(id);
      clearTimeout(entry.timer);
      entry.resolve(false);
    }
  }

  hasApproval(id: string): boolean {
    return this.pendingApprovals.has(id);
  }

  resolveApproval(id: string, approved: boolean): void {
    const entry = this.pendingApprovals.get(id);
    if (entry) {
      this.pendingApprovals.delete(id);
      clearTimeout(entry.timer);
      entry.resolve(approved);
    }
  }

  private emit(ev: AgentEvent): void {
    this.deps.emit(ev);
  }

  private positiveOr(val: number | undefined, fallback: number): number {
    return typeof val === 'number' && Number.isFinite(val) && val > 0 ? Math.floor(val) : fallback;
  }

  private pushHistory(msg: ChatMessage): void {
    this.messages.push(msg);

    const maxImages = this.positiveOr(this.deps.maxHistoryImages, DEFAULT_MAX_HISTORY_IMAGES);
    let seenImages = 0;
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.images && m.images.length) {
        seenImages++;
        if (seenImages > maxImages) {
          delete m.images;
        }
      }
    }

    const maxMessages = this.positiveOr(this.deps.maxHistoryMessages, DEFAULT_MAX_HISTORY_MESSAGES);
    if (this.messages.length > maxMessages) {
      this.messages.splice(0, this.messages.length - maxMessages);
      while (this.messages.length > 0 && this.messages[0].role === 'tool') {
        this.messages.shift();
      }
    }
  }

  private boundToolOutput(output: string): string {
    const maxChars = this.positiveOr(this.deps.maxToolOutputChars, DEFAULT_MAX_TOOL_OUTPUT_CHARS);
    if (output.length <= maxChars) return output;
    return `${output.slice(0, maxChars)}\n[truncated at ${maxChars} chars]`;
  }

  async turn(userText: string): Promise<void> {
    if (this.running) throw new Error('Agent is already running in this session');
    this.running = true;
    const controller = new AbortController();
    this.controllers.add(controller);

    try {
      const settings = this.deps.getSettings();
      const provider = createProvider(settings);
      this.pushHistory({ role: 'user', content: userText });
      this.emit({ type: 'status', sessionId: this.deps.sessionId, status: 'running' });

      const system = buildSystemPrompt(settings);
      const tools = getToolDefs();

      for (let step = 1; step <= settings.maxSteps; step++) {
        if (controller.signal.aborted) {
          this.emit({ type: 'status', sessionId: this.deps.sessionId, status: 'stopped' });
          return;
        }

        this.emit({ type: 'step', sessionId: this.deps.sessionId, step, maxSteps: settings.maxSteps });

        const convo: ChatMessage[] = [{ role: 'system', content: system }, ...this.messages];
        const resp: ModelResponse = await provider.chat(convo, tools, controller.signal);

        const assistantMsg: ChatMessage = {
          role: 'assistant',
          content: resp.content,
          reasoning: resp.reasoning,
          toolCalls: resp.toolCalls.length ? resp.toolCalls : undefined,
        };
        this.pushHistory(assistantMsg);
        this.emit({
          type: 'assistant-message',
          sessionId: this.deps.sessionId,
          content: resp.content,
          reasoning: resp.reasoning,
        });

        if (!resp.toolCalls.length) {
          this.emit({ type: 'status', sessionId: this.deps.sessionId, status: 'done' });
          return;
        }

        for (const call of resp.toolCalls) {
          if (controller.signal.aborted) {
            this.emit({ type: 'status', sessionId: this.deps.sessionId, status: 'stopped' });
            return;
          }

          if (call.name === 'task_done') {
            const summary = typeof call.arguments?.summary === 'string' ? call.arguments.summary : 'Done';
            this.pushHistory({ role: 'tool', toolCallId: call.id, name: call.name, content: summary });
            this.emit({
              type: 'tool-result',
              sessionId: this.deps.sessionId,
              callId: call.id,
              name: call.name,
              result: { ok: true, output: summary },
            });
            this.emit({ type: 'status', sessionId: this.deps.sessionId, status: 'done', detail: summary });
            return;
          }

          const def = getToolDef(call.name);
          const result = await this.execute(call, def, settings.approvalMode);

          const toolMsg: ChatMessage = {
            role: 'tool',
            toolCallId: call.id,
            name: call.name,
            content: this.boundToolOutput(typeof result.output === 'string' ? result.output : String(result.output ?? '')),
            images: result.imageBase64 ? [result.imageBase64] : undefined,
          };
          this.pushHistory(toolMsg);
          this.emit({
            type: 'tool-result',
            sessionId: this.deps.sessionId,
            callId: call.id,
            name: call.name,
            result,
          });
        }
      }

      if (controller.signal.aborted) {
        this.emit({ type: 'status', sessionId: this.deps.sessionId, status: 'stopped' });
        return;
      }

      this.emit({
        type: 'status',
        sessionId: this.deps.sessionId,
        status: 'done',
        detail: `Stopped: reached max steps (${settings.maxSteps})`,
      });
    } catch (err) {
      if (controller.signal.aborted) {
        try {
          this.emit({ type: 'status', sessionId: this.deps.sessionId, status: 'stopped' });
        } catch {}
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        try {
          this.emit({ type: 'status', sessionId: this.deps.sessionId, status: 'error', detail: msg });
        } catch {}
      }
    } finally {
      this.controllers.delete(controller);
      this.running = false;
    }
  }

  private async execute(
    call: ToolCallRequest,
    def: ToolDefinition | undefined,
    approvalMode: ApprovalMode
  ): Promise<ToolResult> {
    if (!def) {
      this.emit({ type: 'tool-call', sessionId: this.deps.sessionId, call, danger: 'safe' });
      return { ok: false, output: `ERROR: unknown tool '${call.name}'` };
    }

    this.emit({ type: 'tool-call', sessionId: this.deps.sessionId, call, danger: def.danger });

    if (def.danger === 'actuating') {
      if (approvalMode === 'readonly') {
        return {
          ok: false,
          output:
            "ERROR: denied by readonly autonomy mode. Only read-only actions are allowed; ask the user to switch modes if this action is required.",
        };
      }
      if (approvalMode === 'confirm') {
        const approved = await this.requestApproval(call);
        if (!approved) return { ok: false, output: 'ERROR: user denied this action. Do not retry silently.' };
      }
    }

    try {
      return await runTool(call.name, call.arguments ?? {}, { screenshotDir: this.deps.screenshotDir });
    } catch (err) {
      return { ok: false, output: `ERROR: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  private requestApproval(call: ToolCallRequest): Promise<boolean> {
    const id = randomUUID();
    let preview = '';
    try {
      preview = JSON.stringify(call.arguments ?? {}, null, 2).slice(0, 2000);
    } catch {
      preview = String(call.arguments);
    }
    const approval: PendingApproval = { id, sessionId: this.deps.sessionId, tool: call.name, argsPreview: preview };
    this.emit({ type: 'approval-request', sessionId: this.deps.sessionId, approval });

    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingApprovals.has(id)) {
          this.pendingApprovals.delete(id);
          resolve(false);
        }
      }, APPROVAL_TIMEOUT_MS);
      this.pendingApprovals.set(id, { resolve, timer });
    });
  }
}
