import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import { sourceStamp, type SourceStamp } from './source-stamp.js';
import type {
  FileChangeSummary,
  ParsedRun,
  RunStats,
  SessionSummary,
  TimelineSpan,
  ToolResultEvent,
  TraceEvent,
  TraceProvider,
  TraceRun,
} from './schema.js';
import { PARSER_VERSION } from './schema.js';
import { defaultParseCtx, type ParseCtx, type ParserStateBase } from './adapter.js';
import type { TraceAdapter } from './adapter.js';
import { detectAdapter, getAdapter } from './adapters/index.js';
import {
  isZstdPath,
  readHeadLines,
  readJsonlLines,
  readOverlap,
  readSlice,
  readTailLines,
  zstdContentSize,
} from './reader.js';
import { looksLikeOpencodeSession, projectOpencodeSession } from './opencode-projector.js';
import { looksLikeAgyConversation, projectAgyConversation } from './agy-projector.js';
import { emptyStats, oneLine, parseTimestampMs, runIdFor } from './util.js';

/** Full parse result plus state kept alive for live tailing. */
export interface ParseHandle {
  /** Stable across verified appends and cache eviction of unchanged files. */
  generation: string;
  /** Identity of this snapshot, including metadata-only updates. */
  revision: string;
  parsed: ParsedRun;
  adapter: TraceAdapter<any>;
  state: ParserStateBase;
  ctx: ParseCtx;
  filePath: string;
  /** Byte offset just past the last parsed line. */
  byteOffset: number;
  diskStamp: SourceStamp;
  /** Last committed bytes of appendable JSONL files. */
  overlap: Buffer;
  parsedAtMs: number;
  /** OpenCode / Antigravity: the full virtual JSONL text; raw-JSON slices read from here. */
  virtualRaw?: Buffer;
}

const LIVE_WINDOW_MS = 5 * 60 * 1000;

export async function parseTraceFile(
  filePath: string,
  opts: { provider?: TraceProvider; stamp?: SourceStamp } = {},
): Promise<ParseHandle> {
  const isOpencode =
    opts.provider === 'opencode' || (opts.provider === undefined && looksLikeOpencodeSession(filePath));
  const isAgy =
    opts.provider === 'agy' || (opts.provider === undefined && looksLikeAgyConversation(filePath));
  const provider = isOpencode ? 'opencode' : isAgy ? 'agy' : opts.provider;
  const st = opts.stamp ?? await sourceStamp(filePath, provider);
  if (!st) throw new Error('Trace file not found: ' + filePath);
  const adapter = provider ? getAdapter(provider) : detectAdapter(await readHeadLines(filePath, 128 * 1024));
  const opencodeProjection = isOpencode ? await projectOpencodeSession(filePath) : null;
  const agyProjection = isAgy ? await projectAgyConversation(filePath) : null;
  const projection = opencodeProjection
    ? {
        lines: opencodeProjection.lines,
        text: opencodeProjection.text,
        totalBytes: opencodeProjection.totalBytes,
        skippedMessages: opencodeProjection.skippedMessages,
      }
    : agyProjection
      ? {
          lines: agyProjection.lines,
          text: agyProjection.text,
          totalBytes: agyProjection.totalBytes,
          skippedMessages: agyProjection.skippedSteps,
        }
      : null;
  const state = adapter.createState();
  // Budget by content size: a .zst on disk is ~3× smaller than what we parse.
  const contentBytes = isZstdPath(filePath)
    ? ((await zstdContentSize(filePath)) ?? st.size * 4)
    : (projection?.totalBytes ?? st.size);
  const ctx = defaultParseCtx(contentBytes / 3000);
  const events: TraceEvent[] = [];

  let byteOffset = 0;
  let virtualRaw: Buffer | undefined;
  if (projection) {
    if (projection.skippedMessages > 0) {
      state.meta.warnings.push(`${projection.skippedMessages} message(s) could not be loaded`);
    }
    for (const line of projection.lines) {
      byteOffset = line.offset + line.length + 1;
      let obj: unknown;
      try {
        obj = JSON.parse(line.text);
      } catch {
        state.meta.badLines += 1;
        continue;
      }
      events.push(...adapter.parseLine(obj, { offset: line.offset, length: line.length }, state, ctx));
    }
    virtualRaw = Buffer.from(projection.text, 'utf8');
    // Projection offsets are virtual. Disk freshness uses all source files.
    byteOffset = st.size;
  } else {
    for await (const line of readJsonlLines(filePath)) {
      if (line.terminated === false) {
        if (!line.text.trim()) {
          byteOffset = line.offset + line.length;
          continue;
        }
        let obj: unknown;
        try {
          obj = JSON.parse(line.text);
        } catch {
          // Unterminated EOF line that doesn't parse as JSON is likely an
          // in-flight write: leave byteOffset at its start so live tail
          // retries once the newline lands instead of permanently emitting unknown.
          byteOffset = line.offset;
          continue;
        }
        byteOffset = line.offset + line.length;
        events.push(...adapter.parseLine(obj, { offset: line.offset, length: line.length }, state, ctx));
        continue;
      }
      byteOffset = line.offset + line.length + 1;
      if (!line.text.trim()) continue;
      let obj: unknown;
      try {
        obj = JSON.parse(line.text);
      } catch {
        state.meta.badLines += 1;
        events.push({
          id: `e${state.seq}`,
          seq: state.seq++,
          kind: 'unknown',
          agentId: 'main',
          timestampMs: undefined,
          source: { provider: adapter.id, rawType: 'broken-line' },
          loc: { offset: line.offset, length: line.length },
          note: oneLine(line.text, 200),
        });
        continue;
      }
      events.push(...adapter.parseLine(obj, { offset: line.offset, length: line.length }, state, ctx));
    }
  }
  events.push(...adapter.finalize(state, ctx));

  const parsed = buildDerived({
    provider: adapter.id,
    filePath,
    fileName: path.basename(filePath),
    fileSizeBytes: st.size,
    mtimeMs: st.mtimeMs,
    events,
    state,
  });

  return {
    generation: createHash('sha256').update(JSON.stringify([parsed.run.id, st.identity, st.size, st.mtimeMs])).digest('hex'),
    revision: randomUUID(),
    parsed,
    adapter,
    state,
    ctx,
    filePath,
    byteOffset,
    diskStamp: st,
    overlap: projection || isZstdPath(filePath) ? Buffer.alloc(0) : await readOverlap(filePath, byteOffset),
    parsedAtMs: Date.now(),
    virtualRaw,
  };
}

/** Count each millisecond once, including when tools overlap a model request.
 * Only paired tools can establish continuous work across a long silent gap.
 * A user prompt starts a new interval, never ends the preceding wait.
 */
export function estimateActivity(events: TraceEvent[], spans: TimelineSpan[]): number | undefined {
  const intervals: [number, number][] = [];
  for (const span of spans) {
    if (span.spanKind === 'tool' && span.endMs > span.startMs) intervals.push([span.startMs, span.endMs]);
  }
  let previous: number | undefined;
  let request: number | undefined;
  for (const e of events) {
    if (e.kind === 'turn_boundary' || e.kind === 'user_message') {
      request = e.requestIndex;
      previous = e.timestampMs;
      continue;
    }
    if (e.timestampMs === undefined || request === undefined || e.requestIndex !== request) continue;
    if (previous !== undefined && e.timestampMs > previous && e.timestampMs - previous <= 300_000) {
      intervals.push([previous, e.timestampMs]);
    }
    previous = e.timestampMs;
  }
  intervals.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let through = -Infinity;
  for (const [start, end] of intervals) {
    total += Math.max(0, end - Math.max(start, through));
    through = Math.max(through, end);
  }
  return total || undefined;
}

/** Recompute run metadata / stats / spans / file changes from the event list. */
export function buildDerived(input: {
  provider: TraceProvider;
  filePath: string;
  fileName: string;
  fileSizeBytes: number;
  mtimeMs: number;
  events: TraceEvent[];
  state: ParserStateBase;
}): ParsedRun {
  const { events, state } = input;
  const meta = state.meta;

  const stats: RunStats = { ...emptyStats(), byKind: {}, byTool: {}, byToolCategory: {} };
  const bumpKind = (k: TraceEvent['kind']) => {
    stats.byKind[k] = (stats.byKind[k] ?? 0) + 1;
  };

  // Pair tool calls with results for spans/durations.
  const resultsByCallId = new Map<string, ToolResultEvent>();
  for (const e of events) {
    if (e.kind === 'tool_result') resultsByCallId.set(e.callId, e);
  }

  const spans: TimelineSpan[] = [];
  const fileChangeMap = new Map<string, FileChangeSummary>();
  const agents = new Set<string>();
  let lastTimestampMs: number | undefined;
  let firstTimestampMs: number | undefined;
  let title = meta.title || meta.aiTitle;

  // Model request spans: [turn_boundary(N) .. last event of request N].
  let currentSpan: TimelineSpan | null = null;
  let currentSpanRequest: number | undefined = undefined;
  const boundaries: TraceEvent[] = [];
  const lastTsByRequest = new Map<number, number>();

  for (const e of events) {
    stats.events++;
    bumpKind(e.kind);
    if (e.agentId) agents.add(e.agentId);
    if (e.timestampMs !== undefined) {
      if (firstTimestampMs === undefined || e.timestampMs < firstTimestampMs) firstTimestampMs = e.timestampMs;
      if (lastTimestampMs === undefined || e.timestampMs > lastTimestampMs) lastTimestampMs = e.timestampMs;
      if (e.requestIndex !== undefined) {
        const prev = lastTsByRequest.get(e.requestIndex);
        if (prev === undefined || e.timestampMs > prev) lastTsByRequest.set(e.requestIndex, e.timestampMs);
      }
    }

    switch (e.kind) {
      case 'user_message':
        stats.userMessages++;
        if (!title && e.text.trim()) title = oneLine(e.text, 120);
        break;
      case 'synthetic_message':
        stats.syntheticMessages++;
        break;
      case 'assistant_message':
        stats.assistantMessages++;
        break;
      case 'reasoning':
        stats.reasoning++;
        break;
      case 'tool_call': {
        stats.toolCalls++;
        stats.byTool[e.toolName] = (stats.byTool[e.toolName] ?? 0) + 1;
        stats.byToolCategory[e.toolCategory] = (stats.byToolCategory[e.toolCategory] ?? 0) + 1;
        if (e.toolCategory === 'bash') stats.commandsRun++;
        const result = resultsByCallId.get(e.callId);
        const endMs = result?.timestampMs ?? e.timestampMs;
        if (e.timestampMs !== undefined && endMs !== undefined && endMs >= e.timestampMs) {
          spans.push({
            id: `span-${e.id}`,
            eventId: e.id,
            track: e.toolCategory,
            startMs: e.timestampMs,
            endMs,
            label: `${e.toolName} ${oneLine(e.summary, 60)}`,
            spanKind: 'tool',
            isError: result?.isError,
          });
          stats.toolTimeMs += endMs - e.timestampMs;
        }
        break;
      }
      case 'tool_result':
        stats.toolResults++;
        if (e.isError) stats.errors++;
        break;
      case 'error':
        stats.errors++;
        break;
      case 'compaction':
        stats.compactions++;
        break;
      case 'file_change': {
        stats.fileChanges++;
        const existing = fileChangeMap.get(e.path);
        const incomplete = e.additions === undefined || e.deletions === undefined;
        const add = e.additions ?? 0;
        const del = e.deletions ?? 0;
        if (existing) {
          if (incomplete) existing.incompleteDiffstat = true;
          existing.additions += add;
          existing.deletions += del;
          if (e.causedByEventId && !existing.eventIds.includes(e.causedByEventId)) {
            existing.eventIds.push(e.causedByEventId);
          }
        } else {
          fileChangeMap.set(e.path, {
            path: e.path,
            changeType: e.changeType,
            ...(incomplete && { incompleteDiffstat: true }),
            additions: add,
            deletions: del,
            eventIds: e.causedByEventId ? [e.causedByEventId] : [e.id],
          });
        }
        break;
      }
      case 'turn_boundary': {
        boundaries.push(e);
        // Close previous model span at its own last observed request event
        // (never stretch it across inter-turn user wait/idle time).
        if (currentSpan) {
          spans.push(currentSpan);
        }
        currentSpan = null;
        if (e.timestampMs !== undefined) {
          currentSpan = {
            id: `span-${e.id}`,
            eventId: e.id,
            track: 'model',
            startMs: e.timestampMs,
            endMs: e.timestampMs,
            label: `Request ${e.requestIndex + 1}${e.model ? ` · ${e.model}` : ''}`,
            spanKind: 'request',
          };
          currentSpanRequest = e.requestIndex;
        }
        break;
      }
      default:
        break;
    }

    // Extend the open model span only with events belonging to this request,
    // so inter-turn user messages or idle gaps never inflate modelTimeMs.
    if (currentSpan && e.kind !== 'turn_boundary' && e.timestampMs !== undefined) {
      if (e.requestIndex !== undefined && e.requestIndex !== currentSpanRequest) {
        // Event belongs to a different request (boundary missing) → close the span.
        currentSpan.endMs = Math.max(currentSpan.endMs, currentSpan.startMs);
        spans.push(currentSpan);
        currentSpan = null;
      } else if (e.requestIndex === currentSpanRequest && e.timestampMs >= currentSpan.startMs) {
        currentSpan.endMs = e.timestampMs;
      }
    }
  }
  if (currentSpan) spans.push(currentSpan);

  // Request durations for the boundary rows.
  for (const b of boundaries) {
    const last = b.timestampMs !== undefined && b.requestIndex !== undefined ? lastTsByRequest.get(b.requestIndex) : undefined;
    if (last !== undefined && b.timestampMs !== undefined && last > b.timestampMs) {
      b.durationMs = last - b.timestampMs;
    }
  }

  let maxRequest = 0;
  for (const e of events) {
    if (e.kind === 'turn_boundary' && e.requestIndex + 1 > maxRequest) maxRequest = e.requestIndex + 1;
  }
  stats.requests = maxRequest;
  meta.usage.modelRequests = Math.max(maxRequest, meta.usage.modelRequests);
  stats.filesChanged = fileChangeMap.size;
  stats.agents = Math.max(1, agents.size);
  stats.modelTimeMs = spans.filter((s) => s.track === 'model').reduce((a, s) => a + (s.endMs - s.startMs), 0);

  // Prefer line-level timestamps (they include non-event lines like session_meta).
  const startedAtMs = parseTimestampMs(meta.startedAt) ?? firstTimestampMs;
  const endedAtMs = parseTimestampMs(meta.endedAt) ?? lastTimestampMs;
  const durationMs =
    startedAtMs !== undefined && endedAtMs !== undefined && endedAtMs >= startedAtMs ? endedAtMs - startedAtMs : undefined;

  const warnings = [...meta.warnings];
  const skipped = Object.entries(meta.skippedTypes).filter(([, n]) => n > 0);
  if (skipped.length > 0) {
    warnings.push(`summarized non-event lines: ${skipped.map(([t, n]) => `${t}×${n}`).join(', ')}`);
  }

  const run: TraceRun = {
    id: runIdFor(input.provider, input.filePath, meta.sessionId),
    provider: input.provider,
    title: title ?? input.fileName,
    project: meta.project ?? projectFromPath(input.filePath),
    cwd: meta.cwd,
    gitRepo: meta.gitRepo,
    gitBranch: meta.gitBranch,
    startedAt: meta.startedAt,
    endedAt: meta.endedAt,
    durationMs: meta.harbor?.durationMs ?? durationMs,
    activeMs: estimateActivity(events, spans),
    models: [...meta.models],
    usage: meta.usage,
    stats,
    filePath: input.filePath,
    fileName: meta.harbor?.fileName ?? input.fileName,
    harbor: meta.harbor,
    fileSizeBytes: input.fileSizeBytes,
    mtimeMs: input.mtimeMs,
    live: input.provider !== 'harbor' && Date.now() - input.mtimeMs < LIVE_WINDOW_MS,
    parserVersion: PARSER_VERSION,
    warnings,
    notes: meta.notes.length > 0 ? [...meta.notes] : undefined,
    costUSD: meta.costUSD,
    linesAdded: meta.linesAdded,
    linesRemoved: meta.linesRemoved,
    prLinks: meta.prLinks.length > 0 ? [...meta.prLinks] : undefined,
  };

  const fileChanges = [...fileChangeMap.values()].sort((a, b) => b.additions + b.deletions - (a.additions + a.deletions));
  return { run, events, spans, fileChanges };
}

function projectFromPath(filePath: string): string {
  const dir = path.basename(path.dirname(filePath));
  return dir || path.basename(filePath);
}

/** Fast session summary for the library list — head/tail read only, no full parse. */
export async function summarizeTraceFile(
  filePath: string,
  provider?: TraceProvider,
  opts: {
    stamp?: SourceStamp;
    /** Resolves a provider session id to its official UI title (Codex: session_index thread_name). */
    titleResolver?: (provider: TraceProvider, sessionId: string) => Promise<string | undefined>;
  } = {},
): Promise<SessionSummary | null> {
  if (provider === 'opencode' || (provider === undefined && looksLikeOpencodeSession(filePath))) {
    return summarizeOpencodeSession(filePath, opts.stamp ?? await sourceStamp(filePath, 'opencode'));
  }
  if (provider === 'agy' || (provider === undefined && looksLikeAgyConversation(filePath))) {
    return summarizeAgyConversation(filePath, opts.stamp ?? await sourceStamp(filePath, 'agy'));
  }
  const st = opts.stamp ?? await sourceStamp(filePath);
  if (!st) return null;

  let head: unknown[];
  try {
    const budget = 512 * 1024;
    head = await readHeadLines(filePath, isZstdPath(filePath) ? budget : Math.min(st.size + 1, budget));
  } catch {
    return null;
  }
  if (head.length === 0) return null;
  const adapter = provider ? getAdapter(provider) : detectAdapter(head);

  // Lightweight pass over head lines for title/models/cwd.
  // Claude Code title lines ("custom-title"/"ai-title") repeat and refresh as the
  // session grows — the UI shows the latest, so title-line values overwrite each
  // other (user-set custom-title wins over everything). A first-user-message
  // fallback only applies until a real title line shows up.
  let title: string | undefined;
  let titleIsDefinitive = false; // user-set custom-title: later titles never override
  let preview: string | undefined;
  let sawTitleLine = false; // custom-title / ai-title seen (vs. user-message fallback)
  let cwd: string | undefined;
  let gitBranch: string | undefined;
  const models = new Set<string>();
  let startedAt: string | undefined;
  let sessionId: string | undefined;
  for (const line of head) {
    if (!line || typeof line !== 'object') continue;
    const o = line as Record<string, any>;
    if (!startedAt && typeof o.timestamp === 'string') startedAt = o.timestamp;
    if (typeof o.timestamp === 'string' && (!startedAt || o.timestamp < startedAt)) startedAt = o.timestamp;
    if (!cwd && typeof o.cwd === 'string') cwd = o.cwd;
    if (!gitBranch && typeof o.gitBranch === 'string') gitBranch = o.gitBranch;
    if (!sessionId && typeof o.sessionId === 'string') sessionId = o.sessionId;
    if (typeof o.message?.model === 'string') models.add(o.message.model);
    if (o.type === 'turn_context' && typeof o.payload?.model === 'string') models.add(o.payload.model);
    if (o.type === 'session_meta' && o.payload) {
      if (typeof o.payload.id === 'string') sessionId = o.payload.id;
      if (typeof o.payload.cwd === 'string') cwd = o.payload.cwd;
      if (typeof o.payload.git?.branch === 'string') gitBranch = o.payload.git.branch;
    }
    // pi session header: {"type":"session","id":...,"cwd":...}
    if (adapter.id === 'pi' && o.type === 'session') {
      if (typeof o.id === 'string') sessionId = o.id;
      if (typeof o.cwd === 'string') cwd = o.cwd;
    }
    if (adapter.id === 'pi' && o.type === 'model_change' && typeof o.modelId === 'string') {
      models.add(o.modelId);
    }
    // Legacy Codex v0 bare session header: {"id":...,"timestamp":...,"instructions":...}
    if (
      adapter.id === 'codex' &&
      o.type === undefined &&
      typeof o.id === 'string' &&
      'instructions' in o
    ) {
      sessionId = o.id;
      if (typeof o.cwd === 'string') cwd = o.cwd;
    }
    const t = headTitleOf(o);
    if (!preview && t && !t.isTitleLine) preview = t.text;
    if (!preview && o.payload?.role === 'user' && Array.isArray(o.payload.content)) {
      // Codex attachment preambles can be much longer than the actual task.
      for (const part of o.payload.content) {
        const request = typeof part?.text === 'string' ? part.text.split('## My request:')[1] : undefined;
        if (request?.trim()) { preview = oneLine(request, 120); break; }
      }
    }
    if (t) {
      if (t.definitive) {
        title = t.text;
        titleIsDefinitive = true;
        sawTitleLine = true;
      } else if (t.isTitleLine) {
        sawTitleLine = true;
        if (!titleIsDefinitive) title = t.text; // latest ai-title wins
      } else if (!title && !sawTitleLine) {
        title = t.text; // first-user-message fallback only
      }
    }
  }

  let endedAt: string | undefined;
  let tail: Awaited<ReturnType<typeof readTailLines>> | undefined;
  try {
    tail = await readTailLines(filePath, 256 * 1024);
    endedAt = tail.lastTimestamp;
  } catch {
    /* ignore */
  }

  // Large Claude Code sessions push their title lines past the head budget —
  // the CLI keeps rewriting them near the end of the file, so a title seen in
  // the tail (newest) beats the head scan.
  if (tail && (!sawTitleLine || !titleIsDefinitive)) {
    for (let i = tail.lines.length - 1; i >= 0; i--) {
      const line = tail.lines[i];
      if (!line || typeof line !== 'object') continue;
      const t = headTitleOf(line as Record<string, any>);
      if (t?.isTitleLine && !t.definitive) {
        if (!titleIsDefinitive) title = t.text; // latest ai-title wins
        break;
      }
      if (t?.definitive) {
        title = t.text; // user-set custom-title beats everything
        titleIsDefinitive = true;
        sawTitleLine = true;
        break;
      }
    }
  }

  // Codex rollouts carry no title lines — the official UI title comes from the
  // session index and outranks the first-user-message fallback.
  if (sessionId && opts.titleResolver && adapter.id === 'codex') {
    try {
      const official = (await opts.titleResolver(adapter.id, sessionId)) ?? undefined;
      if (official && !titleIsDefinitive) title = official;
    } catch {
      /* index unavailable → keep the fallback title */
    }
  }

  return {
    id: runIdFor(adapter.id, filePath, sessionId),
    provider: adapter.id,
    title: title ?? path.basename(filePath),
    preview: preview !== title ? preview : undefined,
    project: cwd
      ? (cwd.split('/').filter(Boolean).pop() ?? cwd)
      : projectFromPath(filePath),
    startedAt,
    endedAt,
    models: [...models],
    filePath,
    fileName: path.basename(filePath),
    fileSizeBytes: st.size,
    mtimeMs: st.mtimeMs,
    live: Date.now() - st.mtimeMs < LIVE_WINDOW_MS,
    gitBranch,
  };
}

/** OpenCode sessions are multi-file — summarize from a full projection. */
async function summarizeOpencodeSession(filePath: string, st: SourceStamp | null): Promise<SessionSummary | null> {
  if (!st) return null;
  let projection;
  try {
    projection = await projectOpencodeSession(filePath);
  } catch {
    return null;
  }
  const adapter = getAdapter('opencode');
  const state = adapter.createState();
  const ctx = defaultParseCtx(0);
  let title: string | undefined;
  for (let i = 0; i < projection.lines.length; i++) {
    let obj: unknown;
    try {
      obj = JSON.parse(projection.lines[i]!.text);
    } catch {
      continue;
    }
    const produced = adapter.parseLine(obj, { offset: 0, length: 0 }, state, ctx);
    if (!title) {
      const user = produced.find((e) => e.kind === 'user_message') as
        | { text?: string } | undefined;
      if (user?.text?.trim()) title = oneLine(user.text, 120);
    }
    if (i > 400) break; // title/models live in the head
  }
  const meta = state.meta;
  if (meta.startedAt === undefined && meta.endedAt === undefined && meta.models.size === 0) {
    return null; // empty/unusable session
  }
  return {
    id: runIdFor('opencode', filePath, meta.sessionId),
    provider: 'opencode',
    title: meta.title ?? title ?? path.basename(filePath),
    preview: meta.title && title !== meta.title ? title : undefined,
    project: meta.project ?? projectFromPath(filePath),
    startedAt: meta.startedAt,
    endedAt: meta.endedAt,
    models: [...meta.models],
    filePath,
    fileName: path.basename(filePath),
    fileSizeBytes: projection.totalBytes,
    mtimeMs: st.mtimeMs,
    live: Date.now() - st.mtimeMs < LIVE_WINDOW_MS,
  };
}

/** Antigravity conversations are single SQLite DBs — summarize from a full projection. */
async function summarizeAgyConversation(filePath: string, st: SourceStamp | null): Promise<SessionSummary | null> {
  if (!st) return null;
  let projection;
  try {
    projection = await projectAgyConversation(filePath);
  } catch {
    return null;
  }
  const adapter = getAdapter('agy');
  const state = adapter.createState();
  const ctx = defaultParseCtx(0);
  let title: string | undefined;
  for (let i = 0; i < projection.lines.length; i++) {
    let obj: unknown;
    try {
      obj = JSON.parse(projection.lines[i]!.text);
    } catch {
      continue;
    }
    const produced = adapter.parseLine(obj, { offset: 0, length: 0 }, state, ctx);
    if (!title) {
      const user = produced.find((e) => e.kind === 'user_message') as
        | { text?: string } | undefined;
      if (user?.text?.trim()) title = oneLine(user.text, 120);
    }
  }
  adapter.finalize(state, ctx);
  const meta = state.meta;
  if (meta.startedAt === undefined && meta.endedAt === undefined && meta.models.size === 0) {
    return null; // empty/unusable conversation
  }
  return {
    id: runIdFor('agy', filePath, meta.sessionId),
    provider: 'agy',
    title: meta.title ?? title ?? path.basename(filePath),
    preview: meta.title && title !== meta.title ? title : undefined,
    project: meta.project ?? projectFromPath(filePath),
    startedAt: meta.startedAt,
    endedAt: meta.endedAt,
    models: [...meta.models],
    filePath,
    fileName: path.basename(filePath),
    fileSizeBytes: st.size,
    mtimeMs: st.mtimeMs,
    live: Date.now() - st.mtimeMs < LIVE_WINDOW_MS,
  };
}

function headTitleOf(
  o: Record<string, any>,
): { text: string; isTitleLine: boolean; definitive: boolean } | undefined {
  // Claude Code human prompt.
  if (o.type === 'user' && typeof o.message?.content === 'string' && o.origin?.kind === 'human') {
    return { text: oneLine(o.message.content, 120), isTitleLine: false, definitive: false };
  }
  if (o.type === 'custom-title' && typeof o.customTitle === 'string') {
    return { text: oneLine(o.customTitle, 120), isTitleLine: true, definitive: true };
  }
  // Claude Code v2.1.270+: CLI-generated title, refreshed as the session grows.
  if (o.type === 'ai-title' && typeof o.aiTitle === 'string') {
    return { text: oneLine(o.aiTitle, 120), isTitleLine: true, definitive: false };
  }
  // Codex user message (not an injected context block).
  if (o.type === 'response_item' && o.payload?.type === 'message' && o.payload?.role === 'user') {
    const text = Array.isArray(o.payload.content)
      ? o.payload.content.map((b: any) => (typeof b?.text === 'string' ? b.text : '')).join('\n').trim()
      : '';
    const trimmed = text.trimStart();
    if (text && !trimmed.startsWith('<') && !trimmed.startsWith('# Files mentioned')) {
      return { text: oneLine(text, 120), isTitleLine: false, definitive: false };
    }
  }
  // pi user message.
  if (o.type === 'message' && o.message?.role === 'user' && Array.isArray(o.message.content)) {
    const text = o.message.content
      .map((b: any) => (b?.type === 'text' && typeof b.text === 'string' ? b.text : ''))
      .join('\n')
      .trim();
    if (text) return { text: oneLine(text, 120), isTitleLine: false, definitive: false };
  }
  return undefined;
}

/** Decode a Claude projects directory name ("-Users-foo-bar" → "/Users/foo/bar"). */
export function decodeClaudeDirName(dirName: string): string {
  if (!dirName.startsWith('-')) return dirName;
  return dirName.replace(/^-/, '/').replace(/-/g, '/');
}

/** Read raw JSON for one event's source line. */
export async function readEventRaw(handle: ParseHandle, event: TraceEvent): Promise<unknown | null> {
  if (!event.loc) return null;
  let raw: string;
  if (handle.virtualRaw !== undefined) {
    // OpenCode: loc points into the projected virtual JSONL stream.
    raw = handle.virtualRaw.subarray(event.loc.offset, event.loc.offset + event.loc.length).toString('utf8');
  } else {
    raw = await readSlice(handle.filePath, event.loc.offset, event.loc.length);
  }
  try {
    return JSON.parse(raw.trim());
  } catch {
    return null;
  }
}
