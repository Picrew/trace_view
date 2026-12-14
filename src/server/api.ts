import type { IncomingMessage, ServerResponse } from 'node:http';
import { open } from 'node:fs/promises';
import { Buffer } from 'node:buffer';
import type { TraceEvent } from '../core/schema.js';
import type { ParseHandle } from '../core/run-builder.js';
import { isZstdPath, readJsonlLines } from '../core/reader.js';

/** Remove server-only fields and over-size payloads before sending to the UI. */
export function stripForTransport(event: TraceEvent): TraceEvent {
  const { loc: _loc, ...rest } = event as TraceEvent & { loc?: unknown };
  void _loc;
  if (rest.kind === 'tool_call' && rest.input !== undefined) {
    (rest as any).input = shrinkValue(rest.input, 16_384);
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
      return `request ${e.requestIndex + 1} ${e.model ?? ''} ${e.turnId ?? ''}`;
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

/** Flatten all string leaves in a parsed JSON record for raw-source full-text search. */
function collectRawStrings(val: unknown, out: string[]): void {
  if (typeof val === 'string') {
    if (val) out.push(val);
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) collectRawStrings(item, out);
    return;
  }
  if (val && typeof val === 'object') {
    for (const v of Object.values(val as Record<string, unknown>)) collectRawStrings(v, out);
  }
}

function rawLineSearchText(rawLine: string): string {
  try {
    const parsed = JSON.parse(rawLine);
    const parts: string[] = [];
    collectRawStrings(parsed, parts);
    return parts.join('\n');
  } catch {
    return rawLine;
  }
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

/**
 * Full-content run search: searches in-memory event text/arguments first, then
 * inspects the full source line for any truncated event (`e.truncated === true`)
 * that missed in the preview window. Uses a single stream pass for `.zst` and a
 * single file handle for plain files.
 */
export async function searchRun(handle: ParseHandle, query: string, limit = 200): Promise<SearchResult> {
  const q = query.toLowerCase();
  if (!q) return { matches: [], truncated: false };
  const qNorm = q.replace(/\s+/g, ' ');
  const events = handle.parsed.events;
  const hitBySeq = new Map<number, SearchMatch>();
  const rawCandidates: TraceEvent[] = [];

  for (const e of events) {
    const hit = findInText(eventHaystack(e), q, qNorm);
    if (hit) {
      hitBySeq.set(e.seq, toSearchMatch(e, hit));
    } else if ((e as { truncated?: boolean }).truncated === true && e.loc && e.loc.length > 0) {
      rawCandidates.push(e);
    }
  }

  if (rawCandidates.length > 0) {
    const inspectRaw = (e: TraceEvent, rawText: string) => {
      const searchText = rawLineSearchText(rawText);
      const hit = findInText(searchText, q, qNorm);
      if (hit) hitBySeq.set(e.seq, toSearchMatch(e, hit, true));
    };

    if (handle.virtualRaw !== undefined) {
      const buf = Buffer.from(handle.virtualRaw, 'utf8');
      for (const e of rawCandidates) {
        const loc = e.loc!;
        const rawText = buf.subarray(loc.offset, loc.offset + loc.length).toString('utf8');
        inspectRaw(e, rawText);
      }
    } else if (isZstdPath(handle.filePath)) {
      const byOffset = new Map<number, TraceEvent[]>();
      for (const e of rawCandidates) {
        const list = byOffset.get(e.loc!.offset);
        if (list) list.push(e);
        else byOffset.set(e.loc!.offset, [e]);
      }
      try {
        for await (const line of readJsonlLines(handle.filePath)) {
          const group = byOffset.get(line.offset);
          if (!group) continue;
          for (const e of group) inspectRaw(e, line.text);
          byOffset.delete(line.offset);
          if (byOffset.size === 0) break;
        }
      } catch {
        /* best-effort on unreadable archive */
      }
    } else {
      let fh: Awaited<ReturnType<typeof open>> | null = null;
      try {
        fh = await open(handle.filePath, 'r');
        // Cache decoded line text by offset when multiple events share one source line.
        const lineCache = new Map<number, string>();
        for (const e of rawCandidates) {
          const loc = e.loc!;
          let rawText = lineCache.get(loc.offset);
          if (rawText === undefined) {
            const buf = Buffer.alloc(loc.length);
            const { bytesRead } = await fh.read(buf, 0, loc.length, loc.offset);
            rawText = buf.subarray(0, bytesRead).toString('utf8');
            lineCache.set(loc.offset, rawText);
          }
          inspectRaw(e, rawText);
        }
      } catch {
        /* best-effort on vanished file */
      } finally {
        await fh?.close();
      }
    }
  }

  const ordered: SearchMatch[] = [];
  let truncated = false;
  for (const e of events) {
    const m = hitBySeq.get(e.seq);
    if (!m) continue;
    if (ordered.length >= limit) {
      truncated = true;
      break;
    }
    ordered.push(m);
  }
  return { matches: ordered, truncated };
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
  return handle.parsed.events.find((e) => e.seq === seq);
}
