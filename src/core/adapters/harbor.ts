import { newParserMeta, type ParseCtx, type ParserStateBase, type TraceAdapter } from '../adapter.js';
import type { EventLoc, HarborInfo, TraceEvent, TraceUsage, ToolResultEvent } from '../schema.js';
import { classifyTool, executionExitCode, oneLine, parseTimestampMs, toolSummary, truncate } from '../util.js';

type Fields = Record<string, unknown>;
export function fields(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}
function label(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? oneLine(value, 180) : undefined;
}
function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
function decode(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}
function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  if (Array.isArray(value)) return value.map(text).join('\n');
  const part = fields(value);
  if (typeof part.text === 'string') return part.text;
  if (part.type === 'image' || part.type === 'image_url') return '[image]';
  return JSON.stringify(value);
}

export function isStep(value: unknown): boolean {
  const item = fields(value);
  return typeof (item.source ?? item.role) === 'string' &&
    ['message', 'content', 'tool_calls', 'reasoning_content', 'observation'].some(k => k in item);
}

/** Compact first line of a local copy. Subsequent lines are original source steps. */
export interface HarborHeader {
  harbor: HarborInfo;
  importedAt: number;
  title: string;
  project: string;
  model?: string;
  startedAt?: string;
  totals: Partial<TraceUsage>;
  cost?: number;
  error?: string;
}

export function harborDocument(value: unknown, fileName: string, importedAt: number, record?: number) {
  const outer = fields(value);
  const inner = fields(outer.trajectory);
  const root = outer.trajectory ? { ...outer, ...inner } : outer;
  const pair = Array.isArray(root.prompt) && Array.isArray(root.completion)
    ? [...root.prompt, ...root.completion] : undefined;
  const steps = Array.isArray(value) ? value : Array.isArray(root.trajectory) ? root.trajectory :
    root.steps ?? root.messages ?? pair;
  if (!Array.isArray(steps) || !steps.length || !steps.every(isStep)) {
    throw new Error('Expected trajectory steps or messages. For Harbor trials select agent/trajectory.json, not an index or result.json.');
  }
  const agent = fields(root.agent);
  const extra = fields(root.extra);
  const timing = fields(root.timing);
  const totals = fields(root.final_metrics ?? root.token_usage ?? root.usage);
  const firstUser = steps.find(s => (s.source ?? s.role) === 'user');
  const firstModel = steps.find(s => s.model_name || s.model);
  const seconds = number(extra.time_elapsed_sec ?? root.time_elapsed ?? timing.total);
  const started = number(timing.start_time);
  const format = label(root.schema_version) ?? (pair ? 'Rollout' : steps[0].source ? 'ATIF' : 'Messages');
  const task = label(root.task_name ?? fields(root.info).task_name ?? root.task_id ?? extra.task_name ?? extra.task_id);
  const sessionId = label(root.session_id);
  const trajectoryId = label(root.trajectory_id ?? root.run_id);
  const example = typeof root.example_id === 'number' ? `Example ${root.example_id}` : label(root.example_id);
  const header: HarborHeader = {
    importedAt,
    harbor: {
      fileName, record, steps: steps.length, format, sessionId, trajectoryId,
      agent: label(agent.name ?? root.agent),
      reward: number(root.reward ?? fields(fields(root.verifier_result).rewards).reward ?? extra.reward),
      status: label(root.status ?? extra.native_status ?? root.stop_condition) ??
        (root.is_truncated ? 'truncated' : root.is_completed ? 'completed' : undefined),
      durationMs: seconds !== undefined && seconds >= 0 ? Math.round(seconds * 1000) : undefined,
    },
    title: task ?? label(root.title ?? root.trial_name) ?? label(text(firstUser?.message ?? firstUser?.content)) ??
      trajectoryId ?? sessionId ?? example ?? fileName,
    project: [example ?? trajectoryId ?? sessionId, fileName + (record ? ` #${record}` : '')].filter(Boolean).join(' · '),
    model: label(agent.model_name ?? root.model_name ?? root.model ?? firstModel?.model_name ?? firstModel?.model),
    startedAt: started !== undefined && Math.abs(started) < 8.64e12 ? new Date(started * 1000).toISOString() : label(root.started_at),
    totals: {
      inputTokens: number(totals.total_prompt_tokens ?? totals.prompt_tokens ?? totals.input_tokens),
      outputTokens: number(totals.total_completion_tokens ?? totals.completion_tokens ?? totals.output_tokens),
      cachedInputTokens: number(totals.total_cached_tokens ?? totals.cached_tokens),
      reasoningTokens: number(totals.total_reasoning_tokens ?? totals.reasoning_tokens),
    },
    cost: number(totals.total_cost_usd ?? totals.cost_usd),
    error: root.error ? oneLine(text(root.error), 500) : undefined,
  };
  return { header, steps };
}

interface HarborState extends ParserStateBase {
  header?: HarborHeader;
  calls: Map<string, { id: string; name: string }>;
}

export class HarborAdapter implements TraceAdapter<HarborState> {
  readonly id = 'harbor' as const;
  readonly label = 'Harbor';
  detect(): boolean { return false; } // Only explicit offline imports use this adapter.

  createState(): HarborState {
    return { seq: 0, meta: newParserMeta(), calls: new Map() };
  }

  parseLine(line: unknown, loc: EventLoc, state: HarborState, ctx: ParseCtx): TraceEvent[] {
    const { meta } = state;
    if (loc.offset === 0) {
      const header = state.header = line as HarborHeader;
      meta.harbor = header.harbor;
      meta.title = header.title;
      meta.project = header.project;
      meta.startedAt = header.startedAt;
      if (header.model) meta.models.add(header.model);
      return [];
    }
    const step = fields(line);
    const role = String(step.source ?? step.role);
    const model = label(step.model_name ?? step.model) ?? state.header?.model;
    if (model) meta.models.add(model);
    const timestamp = label(step.timestamp);
    const timestampMs = parseTimestampMs(timestamp);
    const stepId = step.step_id != null ? String(step.step_id) : undefined;
    const events: TraceEvent[] = [];
    const agent = role === 'agent' || role === 'assistant';
    const requestIndex = agent ? meta.usage.modelRequests++ : undefined;
    const base = () => ({
      id: `e${state.seq}`, seq: state.seq++, loc, timestamp, timestampMs, stepId,
      agentId: 'main', requestIndex, model, source: { provider: this.id, rawType: role },
    });

    if (agent) {
      const metrics = fields(step.metrics ?? step.usage);
      const inputTokens = number(metrics.prompt_tokens ?? metrics.input_tokens);
      const outputTokens = number(metrics.completion_tokens ?? metrics.output_tokens);
      const cachedInputTokens = number(metrics.cached_tokens);
      meta.usage.inputTokens += inputTokens ?? 0;
      meta.usage.outputTokens += outputTokens ?? 0;
      meta.usage.cachedInputTokens += cachedInputTokens ?? 0;
      meta.usage.reasoningTokens += number(metrics.reasoning_tokens ?? fields(metrics.extra).reasoning_tokens) ?? 0;
      const cost = number(metrics.cost_usd);
      if (cost !== undefined) meta.costUSD = (meta.costUSD ?? 0) + cost;
      events.push({
        ...base(), kind: 'turn_boundary', requestIndex: requestIndex!, derived: true,
        usage: inputTokens !== undefined || outputTokens !== undefined
          ? { inputTokens: inputTokens ?? 0, outputTokens: outputTokens ?? 0, cachedInputTokens } : undefined,
      });
      const reasoning = text(step.reasoning_content ?? step.reasoning);
      if (reasoning) events.push({ ...base(), kind: 'reasoning', ...truncate(reasoning, ctx.textLimit) });
    }
    const message = text(step.message ?? step.content);
    const preview = truncate(message, ctx.textLimit);
    if (role === 'user') events.push({ ...base(), kind: 'user_message', ...preview });
    else if (agent && message) events.push({ ...base(), kind: 'assistant_message', ...preview });
    else if (role === 'system' || role === 'developer') events.push({ ...base(), kind: 'system', subtype: role, ...preview });
    else if (role === 'error') events.push({ ...base(), kind: 'error', message: preview.text, truncated: preview.truncated });

    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    const ids: string[] = [];
    for (const raw of calls) {
      const call = fields(decode(raw));
      const fn = fields(call.function);
      const toolName = label(call.function_name ?? fn.name ?? call.name) ?? 'tool';
      const input = decode(call.arguments ?? fn.arguments ?? call.input);
      const id = String(call.tool_call_id ?? call.id ?? `call-${state.seq}`);
      const callId = state.calls.has(id) ? `${id}@${state.seq}` : id;
      ids.push(id);
      state.calls.set(id, { id: callId, name: toolName });
      const { category, mcpServer } = classifyTool(toolName);
      events.push({ ...base(), kind: 'tool_call', callId, toolName, toolCategory: category,
        mcpServer, input, summary: toolSummary(toolName, input) });
    }

    const observed = fields(step.observation).results;
    const results = role === 'tool' || role === 'function' ? [step] : Array.isArray(observed) ? observed : [];
    const grouped = new Map<string, ToolResultEvent>();
    for (const [index, raw] of results.entries()) {
      const result = fields(raw);
      const id = String(result.source_call_id ?? result.tool_call_id ?? ids[index] ?? `result-${state.seq}`);
      const call = state.calls.get(id);
      const callId = call?.id ?? id;
      const output = text(result.content ?? result.output ?? result.error ?? raw);
      const exitCode = number(result.exit_code ?? fields(result.extra).exit_code) ??
        (call && classifyTool(call.name).category === 'bash' ? executionExitCode(output) : undefined);
      const failed = result.is_error === true || result.status === 'error' || result.status === 'failed' ||
        !!result.error || (exitCode !== undefined && exitCode !== 0);
      const confirmed = result.is_error === false || result.status === 'success' || exitCode === 0;
      const isError = failed ? true : confirmed ? false : undefined;
      const previous = grouped.get(callId);
      const combined = truncate(previous ? `${previous.output}\n${output}` : output, ctx.outputLimit);
      if (previous) {
        previous.output = combined.text;
        previous.truncated ||= combined.truncated;
        if (isError) {
          previous.isError = true;
          previous.resultKind = 'error';
          previous.exitCode = exitCode;
        }
      } else {
        const event: ToolResultEvent = {
          ...base(), kind: 'tool_result', callId, toolName: call?.name ?? label(result.name),
          resultKind: isError ? 'error' : 'text', isError, exitCode, output: combined.text, truncated: combined.truncated,
        };
        grouped.set(callId, event);
        events.push(event);
      }
    }
    if (!events.length) events.push({ ...base(), kind: 'unknown', rawType: role, note: oneLine(message) });
    return events;
  }

  finalize(state: HarborState): TraceEvent[] {
    const { header, meta } = state;
    if (!header) return [];
    const start = parseTimestampMs(header.startedAt);
    if (start !== undefined && header.harbor.durationMs !== undefined) {
      const end = start + header.harbor.durationMs;
      if (Number.isFinite(new Date(end).getTime())) meta.endedAt = new Date(end).toISOString();
    }
    // Final metrics include the individual steps. Cached and reasoning tokens are subsets.
    Object.assign(meta.usage, header.totals);
    meta.usage.totalTokens = meta.usage.inputTokens + meta.usage.outputTokens;
    meta.costUSD = header.cost ?? meta.costUSD;
    if (!header.error) return [];
    return [{ id: `e${state.seq}`, seq: state.seq++, kind: 'error', message: header.error,
      agentId: 'main', source: { provider: this.id, rawType: 'rollout_error' } }];
  }
}
