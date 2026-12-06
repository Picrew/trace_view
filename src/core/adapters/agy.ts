import type {
  AssistantMessageEvent,
  EventLoc,
  ReasoningEvent,
  SyntheticMessageEvent,
  ToolCallEvent,
  ToolResultEvent,
  TraceEvent,
  TurnBoundaryEvent,
  UserMessageEvent,
} from '../schema.js';
import { newParserMeta, type ParseCtx, type ParserStateBase, type TraceAdapter } from '../adapter.js';
import { classifyTool, oneLine, toolSummary, truncate } from '../util.js';

export interface AgyState extends ParserStateBase {
  requestIndex: number;
  /** step idx → gen ordinal seen on generation steps (turn detection). */
  lastGenOrdinal: number;
  /** First user text → title fallback. */
  firstUserTitle?: string;
}

/** Step type enums (agy 1.5.x). */
const STEP_USER = 14;
const STEP_GENERATION = 15;
const STEP_TOOL_RESULT = 132;
const STEP_REMINDER = 101;
const STEP_SUMMARY = 23;

/** Status enums: 3 = done, 6 = cancelled, 7 = error. */
const STATUS_DONE = 3;

/**
 * agy (Antigravity CLI) adapter — consumes the virtual JSONL produced by
 * `projectAgyConversation` (src/core/agy-projector.ts):
 *
 *   {"type":"agy_session", cwd, createdMs, …}
 *   {"type":"agy_step", idx, status, stepType, createdMs, …}
 *
 * A generation step (15) starts a model request (turn): it may carry final
 * text, a thinking preview and tool calls. Tool results come back as
 * separate steps (132) keyed by call id. Each turn's token usage rides on
 * its generation step. See docs/trace-format-research.md §8.
 */
export class AgyAdapter implements TraceAdapter<AgyState> {
  readonly id = 'agy' as const;
  readonly label = 'Antigravity';

  detect(headLines: unknown[]): boolean {
    for (const line of headLines) {
      if (!line || typeof line !== 'object') continue;
      const o = line as Record<string, any>;
      if (o.type === 'agy_session' || o.type === 'agy_step') return true;
    }
    return false;
  }

  createState(): AgyState {
    return { seq: 0, meta: newParserMeta(), requestIndex: -1, lastGenOrdinal: -1 };
  }

  parseLine(line: unknown, loc: EventLoc, state: AgyState, ctx: ParseCtx): TraceEvent[] {
    if (!line || typeof line !== 'object') return [];
    const o = line as Record<string, any>;
    if (o.type === 'agy_session') return this.parseSession(o, state);
    if (o.type === 'agy_step') return this.parseStep(o, loc, state, ctx);
    state.meta.skippedTypes[o.type] = (state.meta.skippedTypes[o.type] ?? 0) + 1;
    return [];
  }

  private parseSession(o: Record<string, any>, state: AgyState): TraceEvent[] {
    if (typeof o.cascadeId === 'string') state.meta.sessionId = o.cascadeId;
    else if (typeof o.trajectoryId === 'string') state.meta.sessionId = o.trajectoryId;
    if (typeof o.cwd === 'string') {
      state.meta.cwd = o.cwd;
      if (typeof o.project !== 'string' || o.project === 'default-cli-project') {
        state.meta.project = o.cwd.split('/').filter(Boolean).pop() ?? o.cwd;
      }
    }
    if (typeof o.project === 'string' && o.project && o.project !== 'default-cli-project') {
      state.meta.project = o.project;
    }
    if (typeof o.createdMs === 'number') {
      state.meta.startedAt = new Date(o.createdMs).toISOString();
    }
    return [];
  }

  private parseStep(o: Record<string, any>, loc: EventLoc, state: AgyState, ctx: ParseCtx): TraceEvent[] {
    const provider = 'agy' as const;
    const events: TraceEvent[] = [];
    const stepType = typeof o.stepType === 'number' ? o.stepType : -1;
    const createdMs = typeof o.createdMs === 'number' ? o.createdMs : undefined;
    const doneMs =
      typeof o.doneMs === 'number' ? o.doneMs :
      typeof o.finishedMs === 'number' ? o.finishedMs :
      undefined;
    const timestamp = createdMs !== undefined ? new Date(createdMs).toISOString() : undefined;

    if (createdMs !== undefined) this.trackSpan(state, createdMs);
    if (doneMs !== undefined) this.trackSpan(state, doneMs);

    // Turn context for mid-turn steps (tool results, reminders): they belong
    // to the currently open request, so request-scoped spans/durations and
    // per-turn last timestamps stay whole.
    const inTurn = stepType === STEP_TOOL_RESULT || stepType === STEP_REMINDER;
    const base = {
      timestamp,
      timestampMs: createdMs,
      agentId: 'main',
      requestIndex: inTurn && state.requestIndex >= 0 ? state.requestIndex : undefined,
      turnId: inTurn && state.requestIndex >= 0 ? `gen-${state.requestIndex}` : undefined,
      source: { provider, rawType: 'agy_step', rawSubtype: `t${stepType}` } as const,
      loc,
    };
    const mkEvent = (over: Record<string, unknown>): TraceEvent =>
      ({ ...base, id: `e${state.seq}`, seq: state.seq++, ...over } as TraceEvent);

    if (stepType === STEP_USER) {
      const text = typeof o.text === 'string' ? o.text : '';
      const attachments: any[] = Array.isArray(o.attachments) ? o.attachments : [];
      const hasImages = attachments.some((a) => typeof a?.mime === 'string' && a.mime.startsWith('image/'));
      if (!state.firstUserTitle && text.trim()) state.firstUserTitle = oneLine(text, 120);
      const trimmed = truncate(text, ctx.textLimit);
      events.push(
        mkEvent({
          kind: 'user_message',
          text: trimmed.text,
          hasImages,
          truncated: trimmed.truncated,
          source: { provider, rawType: 'user_step' },
        }) as UserMessageEvent,
      );
      return events;
    }

    if (stepType === STEP_REMINDER) {
      const text = typeof o.text === 'string' ? o.text : '';
      const trimmed = truncate(text, ctx.textLimit);
      events.push(
        mkEvent({
          kind: 'synthetic_message',
          text: trimmed.text,
          syntheticKind: 'injected',
          truncated: trimmed.truncated,
          source: { provider, rawType: 'reminder', rawSubtype: typeof o.reminderKey === 'string' ? o.reminderKey : undefined },
        }) as SyntheticMessageEvent,
      );
      return events;
    }

    if (stepType === STEP_SUMMARY) {
      const text = typeof o.text === 'string' ? o.text : '';
      const trimmed = truncate(text, ctx.textLimit);
      events.push(
        mkEvent({
          kind: 'compaction',
          text: trimmed.text,
          truncated: trimmed.truncated,
          source: { provider, rawType: 'session_summary' },
        }) as TraceEvent,
      );
      return events;
    }

    if (stepType === STEP_TOOL_RESULT) {
      events.push(...this.parseToolResult(o, mkEvent, state, ctx));
      return events;
    }

    if (stepType === STEP_GENERATION) {
      events.push(...this.parseGeneration(o, mkEvent, base, doneMs, state, ctx));
      return events;
    }

    // Unknown step types stay visible.
    state.meta.skippedTypes[`step:${stepType}`] = (state.meta.skippedTypes[`step:${stepType}`] ?? 0) + 1;
    events.push(
      mkEvent({
        kind: 'unknown',
        rawType: `step_type_${stepType}`,
        note: 'unrecognized agy step type',
      }) as TraceEvent,
    );
    return events;
  }

  private parseGeneration(
    o: Record<string, any>,
    mkEvent: (over: Record<string, unknown>) => TraceEvent,
    base: Record<string, unknown>,
    doneMs: number | undefined,
    state: AgyState,
    ctx: ParseCtx,
  ): TraceEvent[] {
    const provider = 'agy' as const;
    const events: TraceEvent[] = [];
    const genOrdinal = typeof o.genOrdinal === 'number' ? o.genOrdinal : undefined;

    // A generation step starts a new model request. genOrdinal repeats across
    // a turn's tool-result steps; a fresh value (or a missing one) starts one.
    const isNewTurn = genOrdinal === undefined || genOrdinal !== state.lastGenOrdinal;
    if (isNewTurn) {
      state.requestIndex += 1;
      state.lastGenOrdinal = genOrdinal ?? state.requestIndex;
    }

    const model =
      typeof o.modelDisplay === 'string' && o.modelDisplay
        ? o.modelDisplay
        : typeof o.model === 'string' && o.model
          ? o.model
          : undefined;
    if (model) state.meta.models.add(model);

    // Per-turn usage rides on the generation step.
    const usage = o.usage as { input?: number; output?: number; reasoning?: number } | undefined;
    if (usage) {
      state.meta.usage.inputTokens += usage.input ?? 0;
      state.meta.usage.outputTokens += usage.output ?? 0;
      state.meta.usage.reasoningTokens += usage.reasoning ?? 0;
      state.meta.usage.totalTokens += (usage.input ?? 0) + (usage.output ?? 0);
      state.meta.usage.modelRequests = state.requestIndex + 1;
    }

    const reqBase = {
      ...base,
      turnId: typeof o.idx === 'number' ? `step-${o.idx}` : undefined,
      requestIndex: state.requestIndex,
      model,
    };
    const mkReqEvent = (over: Record<string, unknown>): TraceEvent =>
      ({
        ...reqBase,
        id: `e${state.seq}`,
        seq: state.seq++,
        ...over,
      }) as TraceEvent;

    events.push(
      mkReqEvent({
        kind: 'turn_boundary',
        requestIndex: state.requestIndex,
        model,
        usage:
          usage && (usage.input !== undefined || usage.output !== undefined)
            ? { inputTokens: usage.input ?? 0, outputTokens: usage.output ?? 0 }
            : undefined,
        source: { provider, rawType: 'generation_step' },
      }) as TurnBoundaryEvent,
    );

    if (typeof o.thinking === 'string' && o.thinking.trim()) {
      const trimmed = truncate(o.thinking, ctx.textLimit);
      events.push(
        mkReqEvent({
          kind: 'reasoning',
          text: trimmed.text,
          truncated: trimmed.truncated,
          source: { provider, rawType: 'thinking_preview' },
        }) as ReasoningEvent,
      );
    }

    const calls: any[] = Array.isArray(o.toolCalls) ? o.toolCalls : [];
    for (const c of calls) {
      const toolName = typeof c.toolName === 'string' && c.toolName ? c.toolName : 'unknown';
      const callId = typeof c.callId === 'string' ? c.callId : '';
      const input = c.argsJson ?? c.args;
      const { category, mcpServer } = classifyTool(toolName);
      events.push(
        mkReqEvent({
          kind: 'tool_call',
          callId,
          toolName,
          toolCategory: category,
          mcpServer,
          input,
          summary: toolSummary(toolName, input),
          source: { provider, rawType: 'tool_call' },
        }) as ToolCallEvent,
      );
    }

    if (typeof o.text === 'string' && o.text.trim()) {
      const trimmed = truncate(o.text, ctx.textLimit);
      events.push(
        mkReqEvent({
          kind: 'assistant_message',
          text: trimmed.text,
          truncated: trimmed.truncated,
          messageId: typeof o.idx === 'number' ? `step-${o.idx}` : undefined,
          source: { provider, rawType: 'generation_step' },
        }) as AssistantMessageEvent,
      );
    }

    void doneMs;
    return events;
  }

  private parseToolResult(
    o: Record<string, any>,
    mkEvent: (over: Record<string, unknown>) => TraceEvent,
    state: AgyState,
    ctx: ParseCtx,
  ): TraceEvent[] {
    const provider = 'agy' as const;
    const events: TraceEvent[] = [];
    const callId = typeof o.callId === 'string' ? o.callId : '';
    const args = o.argsJson ?? o.args;
    const meta = o.resultMeta as Record<string, string> | undefined;
    const toolName = typeof meta?.toolName === 'string' && meta.toolName
      ? meta.toolName
      : typeof args?.toolName === 'string' && args.toolName
        ? args.toolName
        : undefined;
    const { category, mcpServer } = toolName ? classifyTool(toolName) : { category: 'other' as const, mcpServer: undefined };

    const terminal = o.terminal as { cmd?: string; cwd?: string; exit?: number; stdout?: string } | undefined;
    const isError = o.status !== undefined && o.status !== STATUS_DONE;
    const errorText = typeof o.errorText === 'string' ? o.errorText : undefined;

    // Output preference: explicit result text, then terminal stdout, then error.
    let output = typeof o.resultText === 'string' ? o.resultText : '';
    let stdout: string | undefined;
    let exitCode: number | undefined;
    if (terminal) {
      if (typeof terminal.stdout === 'string' && terminal.stdout.trim()) stdout = terminal.stdout;
      if (typeof terminal.exit === 'number') exitCode = terminal.exit;
      if (!output && stdout) output = stdout;
    }
    if (!output && errorText) output = errorText;
    if (isError && errorText && (!output || output.length < errorText.length)) output = errorText;

    const trimmed = truncate(output, ctx.outputLimit);
    let resultKind: ToolResultEvent['resultKind'] = 'text';
    if (isError) resultKind = 'error';
    else if (terminal && stdout !== undefined) resultKind = 'bash';
    else if (category === 'read') resultKind = 'file-read';

    events.push(
      mkEvent({
        kind: 'tool_result',
        callId,
        toolName,
        isError,
        resultKind,
        output: trimmed.text,
        stdout,
        exitCode,
        truncated: trimmed.truncated,
        filePath: typeof o.outputFile === 'string' ? o.outputFile : undefined,
        source: { provider, rawType: 'tool_result_step', rawSubtype: toolName },
      }) as ToolResultEvent,
    );
    void state;
    return events;
  }

  private trackSpan(state: AgyState, ms: number): void {
    const iso = new Date(ms).toISOString();
    if (!state.meta.startedAt || iso < state.meta.startedAt) state.meta.startedAt = iso;
    if (!state.meta.endedAt || iso > state.meta.endedAt) state.meta.endedAt = iso;
  }

  finalize(state: AgyState, ctx: ParseCtx): TraceEvent[] {
    if (!state.meta.title && state.firstUserTitle) state.meta.title = state.firstUserTitle;
    if (state.requestIndex < 0) {
      state.meta.warnings.push('no agy generation steps found');
    }
    void ctx;
    return [];
  }
}
