import { randomUUID } from 'crypto';
import {
  AgentEvent,
  ApprovalMode,
  ChatMessage,
  DangerLevel,
  ModelResponse,
  PendingApproval,
  Settings,
  ToolCallRequest,
  ToolDefinition,
  ToolResult,
} from '../../shared/protocol';
import { createProvider } from '../providers';
import { inspectWorkspacePath, ResolvedWorkspacePath } from '../desktop/files';
import { getToolDef, getToolDefs, runTool } from '../desktop/tools';
import { buildSystemPrompt } from './prompts';

const APPROVAL_TIMEOUT_MS = 300000;
const MAX_APPROVAL_PREVIEW_CHARS = 2000;
const MAX_PREVIEW_KEY_CHARS = 128;
const FILE_READ_TOOLS = new Set(['read_file', 'list_dir', 'search_files']);

function argStr(v: unknown): string {
  return typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v);
}

function truncatePreviewKey(key: string): string {
  if (key.length <= MAX_PREVIEW_KEY_CHARS) return key;
  return `${key.slice(0, MAX_PREVIEW_KEY_CHARS)}...[truncated key]`;
}

function compactPreviewValue(value: unknown, maxStringLen: number, depth = 0): unknown {
  if (typeof value === 'string') {
    if (value.length <= maxStringLen) return value;
    return `${value.slice(0, maxStringLen)}...[truncated ${value.length - maxStringLen} chars]`;
  }
  if (depth >= 4) return value;
  if (Array.isArray(value)) {
    const items = value.slice(0, 20).map((item) => compactPreviewValue(item, maxStringLen, depth + 1));
    if (value.length > 20) items.push(`...[+${value.length - 20} more items]`);
    return items;
  }
  if (value && typeof value === 'object') {
    const obj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === '__proto__') continue;
      obj[truncatePreviewKey(k)] = compactPreviewValue(v, maxStringLen, depth + 1);
    }
    return obj;
  }
  return value;
}

function sanitizePreviewArgs(
  args: Record<string, unknown> | undefined,
  maxStringLen?: number
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!args || typeof args !== 'object') return out;
  for (const [k, v] of Object.entries(args)) {
    if (k === '_approval' || k === '__proto__') continue;
    const safeKey = maxStringLen === undefined ? k : truncatePreviewKey(k);
    out[safeKey] = maxStringLen === undefined ? v : compactPreviewValue(v, maxStringLen);
  }
  return out;
}

function buildApprovalPreview(
  args: Record<string, unknown> | undefined,
  details?: Record<string, unknown>
): string {
  try {
    const cleanArgs = sanitizePreviewArgs(args);
    const payload = details ? { _approval: details, arguments: cleanArgs } : cleanArgs;
    let serialized = JSON.stringify(payload, null, 2);
    if (serialized.length <= MAX_APPROVAL_PREVIEW_CHARS) {
      return serialized;
    }

    const keyCount = Math.max(1, Object.keys(cleanArgs).length);
    const perKeyMax = Math.max(120, Math.floor(1000 / keyCount));
    for (const limit of [perKeyMax, 64]) {
      const compactedArgs = sanitizePreviewArgs(args, limit);
      const compactedPayload = details ? { _approval: details, arguments: compactedArgs } : compactedArgs;
      serialized = JSON.stringify(compactedPayload, null, 2);
      if (serialized.length <= MAX_APPROVAL_PREVIEW_CHARS) {
        return serialized;
      }
    }
    return serialized.slice(0, MAX_APPROVAL_PREVIEW_CHARS);
  } catch {
    if (details) {
      try {
        return JSON.stringify({ _approval: details, arguments: String(args) }, null, 2).slice(
          0,
          MAX_APPROVAL_PREVIEW_CHARS
        );
      } catch {
        // fall through
      }
    }
    return String(args).slice(0, MAX_APPROVAL_PREVIEW_CHARS);
  }
}

export interface RunnerDeps {
  sessionId: string;
  getSettings(): Settings;
  emit(ev: AgentEvent): void;
  screenshotDir: string;
  workspaceRoot?: string;
}

export class AgentRunner {
  private messages: ChatMessage[] = [];
  private running = false;
  private controllers = new Set<AbortController>();
  private pendingApprovals = new Map<string, (approved: boolean) => void>();

  constructor(private deps: RunnerDeps) {}

  get history(): ChatMessage[] {
    return this.messages;
  }

  get isRunning(): boolean {
    return this.running;
  }

  stop(): void {
    for (const c of this.controllers) c.abort();
    for (const [id, resolve] of this.pendingApprovals) {
      this.pendingApprovals.delete(id);
      resolve(false);
    }
  }

  hasApproval(id: string): boolean {
    return this.pendingApprovals.has(id);
  }

  resolveApproval(id: string, approved: boolean): void {
    const resolve = this.pendingApprovals.get(id);
    if (resolve) {
      this.pendingApprovals.delete(id);
      resolve(approved);
    }
  }

  private emit(ev: AgentEvent): void {
    this.deps.emit(ev);
  }

  async turn(userText: string): Promise<void> {
    if (this.running) throw new Error('Agent is already running in this session');
    const settings = this.deps.getSettings();
    const provider = createProvider(settings);
    this.running = true;
    const controller = new AbortController();
    this.controllers.add(controller);

    this.messages.push({ role: 'user', content: userText });
    this.emit({ type: 'status', sessionId: this.deps.sessionId, status: 'running' });

    try {
      const system = buildSystemPrompt(settings);
      let convo: ChatMessage[] = [{ role: 'system', content: system }, ...this.messages];
      const tools = getToolDefs();

      for (let step = 1; step <= settings.maxSteps; step++) {
        this.emit({ type: 'step', sessionId: this.deps.sessionId, step, maxSteps: settings.maxSteps });

        const resp: ModelResponse = await provider.chat(convo, tools, controller.signal);

        const assistantMsg: ChatMessage = {
          role: 'assistant',
          content: resp.content,
          reasoning: resp.reasoning,
          toolCalls: resp.toolCalls.length ? resp.toolCalls : undefined,
        };
        convo.push(assistantMsg);
        this.messages.push(assistantMsg);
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
          if (call.name === 'task_done') {
            const summary = typeof call.arguments.summary === 'string' ? call.arguments.summary : 'Done';
            convo.push({ role: 'tool', toolCallId: call.id, name: call.name, content: summary });
            this.messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: summary });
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
            content: result.output,
            images: result.imageBase64 ? [result.imageBase64] : undefined,
          };
          convo.push(toolMsg);
          this.messages.push(toolMsg);
          this.emit({
            type: 'tool-result',
            sessionId: this.deps.sessionId,
            callId: call.id,
            name: call.name,
            result,
          });
        }
      }

      this.emit({
        type: 'status',
        sessionId: this.deps.sessionId,
        status: 'done',
        detail: `Stopped: reached max steps (${settings.maxSteps})`,
      });
    } catch (err) {
      if (controller.signal.aborted) {
        this.emit({ type: 'status', sessionId: this.deps.sessionId, status: 'stopped' });
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        this.emit({ type: 'status', sessionId: this.deps.sessionId, status: 'error', detail: msg });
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

    const workspaceRoot = this.deps.workspaceRoot ?? process.cwd();
    let effectiveDanger: DangerLevel = def.danger;
    let allowOutsideWorkspace = false;
    let allowClipboardRead = false;
    let approvalDetails: Record<string, unknown> | undefined;
    let rawFilePath: string | undefined;
    let approvedResolvedPath: string | undefined;
    let approvedWorkspaceRoot: string | undefined;

    if (FILE_READ_TOOLS.has(call.name)) {
      rawFilePath = call.name === 'read_file' ? argStr(call.arguments?.path) : (argStr(call.arguments?.path) || '.');
      try {
        const pathInfo = await inspectWorkspacePath(rawFilePath, workspaceRoot);
        if (!pathInfo.withinWorkspace) {
          effectiveDanger = 'actuating';
          approvedResolvedPath = pathInfo.resolvedPath;
          approvedWorkspaceRoot = pathInfo.workspaceRoot;
          approvalDetails = {
            reason: pathInfo.hasDotDot
              ? "Path traversal ('..') escapes workspace"
              : 'Path is outside workspace root',
            resolvedPath: pathInfo.resolvedPath,
            workspaceRoot: pathInfo.workspaceRoot,
          };
        }
      } catch (err) {
        this.emit({ type: 'tool-call', sessionId: this.deps.sessionId, call, danger: 'safe' });
        return { ok: false, output: `ERROR: ${err instanceof Error ? err.message : String(err)}` };
      }
    } else if (call.name === 'clipboard_read') {
      effectiveDanger = 'actuating';
      approvalDetails = { reason: 'Clipboard read accesses data outside the workspace' };
    }

    this.emit({ type: 'tool-call', sessionId: this.deps.sessionId, call, danger: effectiveDanger });

    if (effectiveDanger === 'actuating') {
      if (approvalMode === 'readonly') {
        const detail = FILE_READ_TOOLS.has(call.name)
          ? 'Outside-workspace file reads are not allowed; ask the user to switch modes if this action is required.'
          : call.name === 'clipboard_read'
            ? 'Clipboard reads are not allowed; ask the user to switch modes if this action is required.'
            : 'Only read-only actions are allowed; ask the user to switch modes if this action is required.';
        return {
          ok: false,
          output: `ERROR: denied by readonly autonomy mode. ${detail}`,
        };
      }
      if (approvalMode === 'confirm') {
        const approved = await this.requestApproval(call, approvalDetails);
        if (!approved) return { ok: false, output: 'ERROR: user denied this action. Do not retry silently.' };
        if (FILE_READ_TOOLS.has(call.name) && approvedResolvedPath !== undefined && rawFilePath !== undefined) {
          let recheck: ResolvedWorkspacePath;
          try {
            recheck = await inspectWorkspacePath(rawFilePath, workspaceRoot);
          } catch (err) {
            return { ok: false, output: `ERROR: ${err instanceof Error ? err.message : String(err)}` };
          }
          if (recheck.resolvedPath !== approvedResolvedPath || recheck.workspaceRoot !== approvedWorkspaceRoot) {
            return {
              ok: false,
              output: `ERROR: target path changed during approval (expected '${approvedResolvedPath}', got '${recheck.resolvedPath}')`,
            };
          }
        }
      }
      if (FILE_READ_TOOLS.has(call.name)) allowOutsideWorkspace = true;
      if (call.name === 'clipboard_read') allowClipboardRead = true;
    }

    const effectiveArgs =
      FILE_READ_TOOLS.has(call.name) && approvedResolvedPath !== undefined
        ? { ...(call.arguments ?? {}), path: approvedResolvedPath }
        : (call.arguments ?? {});

    try {
      return await runTool(call.name, effectiveArgs, {
        screenshotDir: this.deps.screenshotDir,
        workspaceRoot,
        allowOutsideWorkspace,
        allowClipboardRead,
      });
    } catch (err) {
      return { ok: false, output: `ERROR: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  private requestApproval(call: ToolCallRequest, details?: Record<string, unknown>): Promise<boolean> {
    const id = randomUUID();
    const preview = buildApprovalPreview(call.arguments, details);
    const approval: PendingApproval = { id, sessionId: this.deps.sessionId, tool: call.name, argsPreview: preview };
    this.emit({ type: 'approval-request', sessionId: this.deps.sessionId, approval });

    return new Promise<boolean>((resolve) => {
      this.pendingApprovals.set(id, resolve);
      setTimeout(() => {
        if (this.pendingApprovals.has(id)) {
          this.pendingApprovals.delete(id);
          resolve(false);
        }
      }, APPROVAL_TIMEOUT_MS);
    });
  }
}
