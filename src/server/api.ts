import type { IncomingMessage, ServerResponse } from 'node:http';
import { open } from 'node:fs/promises';
import { Buffer } from 'node:buffer';
import type { EventLoc, TraceEvent } from '../core/schema.js';
import type { ParseHandle } from '../core/run-builder.js';
import { isZstdPath, readJsonlLines } from '../core/reader.js';
import { payloadBytes } from './event-size.js';

/** Remove server-only fields and over-size payloads before sending to the UI. */
export function stripForTransport(event: TraceEvent): TraceEvent {
  const { loc: _loc, ...rest } = event as TraceEvent & { loc?: unknown };
  void _loc;
  if (rest.kind === 'tool_call' && rest.input !== undefined) {
    rest.input = shrinkValue(rest.input, 16_384);
  }
  return rest;
}

function shrinkValue(value: unknown, maxChars: number): unknown {
  if (typeof value === 'string') {
    return value.length > maxChars ? value.slice(0, maxChars) : value;
  }
  if (Array.isArray(value)) {
    return value.length > 100 ? value.slice(0, 100) : value.map((v) => shrinkValue(v, maxChars));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = shrinkValue(v, maxChars);
    }
    return out;
  }
  return value;
}

// Keep small tool details inline so the common case opens synchronously.
function compactEvent(event: TraceEvent): TraceEvent {
  if (event.kind === 'tool_call' && payloadBytes(event) > 1024) {
    const { input, loc, ...meta } = event;
    return { ...meta, detailsDeferred: true };
  }
  if (event.kind === 'tool_result' && payloadBytes(event) > 1024) {
    const { output, stdout, stderr, structuredPatch, loc, ...meta } = event;
    return { ...meta, detailsDeferred: true };
  }
  return stripForTransport(event);
}

export function transportEvents(events: TraceEvent[], compact: boolean): TraceEvent[] {
  return events.map(compact ? compactEvent : stripForTransport);
}

/** Initial load and SSE resets share one consistent run snapshot. */
export function runSnapshot({ revision, generation, parsed }: ParseHandle, compact = false) {
  return { ...parsed, revision, generation, events: transportEvents(parsed.events, compact) };
}

export interface SearchMatch {
  eventId: string;
  seq: number;
  kind: TraceEvent['kind'];
  toolName?: string;
  timestamp?: string;
  /** Snippet with the match highlighted by ⌷ markers. */
  snippet: string;
  /** True when the match occurred past the preview truncation boundary in raw source content. */
  matchedInRaw?: boolean;
}

export interface SearchResult {
  matches: SearchMatch[];
  /** True when more matches existed beyond `limit`. */
  truncated: boolean;
}

function eventHaystack(e: TraceEvent): string {
  switch (e.kind) {
    case 'user_message':
    case 'synthetic_message':
    case 'assistant_message':
    case 'reasoning':
      return e.text ?? '';
    case 'tool_call':
      return `${e.toolName} ${e.summary} ${safeStringify(e.input)}`;
    case 'tool_result':
      return `${e.toolName ?? ''} ${e.output ?? ''} ${e.stdout ?? ''} ${e.stderr ?? ''} ${e.filePath ?? ''}`;
    case 'error':
      return e.message;
    case 'compaction':
      return e.text ?? 'compaction';
    case 'system':
      return `${e.subtype ?? ''} ${e.text ?? ''}`;
    case 'file_change':
      return e.path;
    case 'turn_boundary':
      return `request ${e.requestIndex + 1} ${e.stepId ? 'step ' + e.stepId : ''} ${e.model ?? ''} ${e.turnId ?? ''}`;
    default:
      return `${(e as any).rawType ?? ''} ${(e as any).note ?? ''}`;
  }
}

function findInText(haystack: string, q: string, qNorm: string): { idx: number; text: string; len: number } | null {
  const lower = haystack.toLowerCase();
  const idx = lower.indexOf(q);
  if (idx !== -1) return { idx, text: haystack, len: q.length };
  if (/\s/.test(q)) {
    // Normalized pass (collapsed whitespace): words wrapped across lines
    // in the source match a query with spaces.
    const norm = lower.replace(/\s+/g, ' ');
    const nIdx = norm.indexOf(qNorm);
    if (nIdx !== -1) return { idx: nIdx, text: norm, len: qNorm.length };
  }
  return null;
}

function toSearchMatch(e: TraceEvent, hit: { idx: number; text: string; len: number }, matchedInRaw?: boolean): SearchMatch {
  return {
    eventId: e.id,
    seq: e.seq,
    kind: e.kind,
    toolName: e.kind === 'tool_call' || e.kind === 'tool_result' ? e.toolName : undefined,
    timestamp: e.timestamp,
    snippet: makeSnippet(hit.text, hit.idx, hit.len),
    ...(matchedInRaw ? { matchedInRaw: true } : {}),
  };
}

/** Full-text search across everything we keep in memory for the run. */
export function searchEvents(events: TraceEvent[], query: string, limit = 200): SearchMatch[] {
  const q = query.toLowerCase();
  if (!q) return [];
  const qNorm = q.replace(/\s+/g, ' ');
  const matches: SearchMatch[] = [];
  for (const e of events) {
    const hit = findInText(eventHaystack(e), q, qNorm);
    if (!hit) continue;
    matches.push(toSearchMatch(e, hit));
    if (matches.length >= limit) break;
  }
  return matches;
}

/** Offsets are monotonic. Keep one open file or one decompression stream. */
function sourceReader(handle: ParseHandle) {
  let file: Awaited<ReturnType<typeof open>> | undefined;
  const archive = isZstdPath(handle.filePath) ? readJsonlLines(handle.filePath) : undefined;
  const virtual = handle.virtualRaw;
  return {
    async read({ offset, length }: EventLoc): Promise<string> {
      if (virtual) return virtual.toString('utf8', offset, offset + length);
      if (archive) {
        let line = await archive.next();
        while (!line.done && line.value.offset < offset) line = await archive.next();
        if (line.done || line.value.offset !== offset) throw new Error('Trace changed during search');
        return line.value.text;
      }
      file ??= await open(handle.filePath, 'r');
      const buf = Buffer.alloc(length);
      const { bytesRead } = await file.read(buf, 0, length, offset);
      return buf.toString('utf8', 0, bytesRead);
    },
    async close() {
      await file?.close();
      await archive?.return(undefined);
    },
  };
}

/** Reuse the provider's own text extraction without mutating the live parser.
 * Match by kind and position within a line: derived turn boundaries may differ
 * when replaying a record in isolation, but content blocks retain their order.
 */
function fullLineEvents(handle: ParseHandle, raw: string, events: TraceEvent[], index: number) {
  const loc = events[index].loc!;
  const { adapter } = handle;
  const originals = adapter.parseLine(JSON.parse(raw), loc, adapter.createState(), {
    outputLimit: Infinity, textLimit: Infinity,
  });
  const key = (e: TraceEvent) => e.kind === 'synthetic_message' ? 'user_message' : e.kind;
  const groups = new Map<string, TraceEvent[]>();
  for (const event of originals.reverse()) {
    const kind = key(event);
    const group = groups.get(kind) ?? [];
    group.push(event);
    groups.set(kind, group);
  }

  // Match all siblings once, including untruncated ones and earlier pages.
  while (index > 0 && events[index - 1].loc?.offset === loc.offset) index--;
  const bySeq = new Map<number, TraceEvent>();
  while (events[index]?.loc?.offset === loc.offset) {
    const event = events[index++];
    const original = groups.get(key(event))?.pop();
    if (original) bySeq.set(event.seq, original);
  }
  return bySeq;
}

/** Search in event order, dropping each source line before advancing to the next. */
export async function searchRun(handle: ParseHandle, query: string, limit = 200, after = -1, until = Infinity): Promise<SearchResult> {
  const q = query.toLowerCase();
  const matches: SearchMatch[] = [];
  if (!q) return { matches, truncated: false };
  const qNorm = q.replace(/\s+/g, ' ');
  const reader = sourceReader(handle);
  const events = handle.parsed.events;
  const end = events.length;
  let rawOffset = -1;
  let full: ReturnType<typeof fullLineEvents> | undefined;
  try {
    let start = 0, high = end;
    while (start < high) {
      const mid = Math.floor((start + high) / 2);
      if (events[mid].seq <= after) start = mid + 1;
      else high = mid;
    }
    for (let i = start; i < end && events[i].seq <= until; i++) {
      const event = events[i];
      let hit = findInText(eventHaystack(event), q, qNorm);
      let matchedInRaw: boolean | undefined;
      if (!hit && 'truncated' in event && event.truncated && event.loc) {
        const { offset } = event.loc;
        if (offset !== rawOffset) {
          full = fullLineEvents(handle, await reader.read(event.loc), events, i);
          rawOffset = offset;
        }
        const original = full?.get(event.seq);
        if (original) hit = findInText(eventHaystack(original), q, qNorm);
        matchedInRaw = true;
      }
      if (!hit) continue;
      if (matches.length === limit) return { matches, truncated: true };
      matches.push(toSearchMatch(event, hit, matchedInRaw));
    }
    return { matches, truncated: false };
  } finally {
    await reader.close();
  }
}

function makeSnippet(text: string, idx: number, matchLen: number): string {
  const start = Math.max(0, idx - 60);
  const end = Math.min(text.length, idx + matchLen + 80);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  const body = text
    .slice(start, end)
    .replace(/\s+/g, ' ')
    .trim();
  return `${prefix}${body}${suffix}`;
}

function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v) ?? '';
  } catch {
    return '';
  }
}

/** SSE headers + no-buffering for event streams. */
export function initSse(res: ServerResponse): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
}

export function readBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

export function sendError(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, { error: message });
}

export function eventBySeq(handle: ParseHandle, eventId: string): TraceEvent | undefined {
  const seq = Number(eventId.replace(/^e/, ''));
  if (!Number.isInteger(seq) || seq < 0) return undefined;
  const { events } = handle.parsed;
  return events[seq]?.seq === seq ? events[seq] : events.find((e) => e.seq === seq);
}
