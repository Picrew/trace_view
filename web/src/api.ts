import type { HarborImportResult, FileChangeSummary, SessionSummary, TimelineSpan, TraceEvent, TraceRun } from './types.js';

export interface LibraryResponse {
  sessions: SessionSummary[];
  dirs: {
    claudeDir: string;
    codexDir: string;
    archivedCodexDir: string;
    opencodeDir: string;
    piDir: string;
    extraDirs: string[];
  };
  lastScan: number;
}

export interface RunDetail {
  run: TraceRun;
  spans: TimelineSpan[];
  fileChanges: FileChangeSummary[];
}

export interface RunSnapshot extends RunDetail {
  events: TraceEvent[];
  revision: string;
  generation: string;
}

export interface SearchMatch {
  eventId: string;
  seq: number;
  kind: TraceEvent['kind'];
  toolName?: string;
  timestamp?: string;
  snippet: string;
  matchedInRaw?: boolean;
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export function readFailure(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 409) return 'Trace changed on disk. Reload to continue.';
    if (error.status === 404) return 'Source unavailable. Check the file and retry.';
  }
  return 'Could not read the trace. Check the local server and retry.';
}

function readOptions(generation: string, signal: AbortSignal): RequestInit {
  return { signal, headers: { 'X-Trace-Generation': generation } };
}

async function json<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    let message = `${res.status}`;
    try {
      const body = (await res.json()) as { error?: string };
      if (body.error) message = body.error;
    } catch {
      /* ignore */
    }
    throw new ApiError(res.status, message);
  }
  return (await res.json()) as T;
}

export const api = {
  library: (refresh = false) => json<LibraryResponse>(`/api/library${refresh ? '?refresh=1' : ''}`),
  snapshot: (runId: string, signal: AbortSignal) => json<RunSnapshot>(`/api/runs/${encodeURIComponent(runId)}/snapshot?view=compact`, { signal }),
  event: (runId: string, eventId: string, generation: string, signal: AbortSignal) =>
    json<TraceEvent>(`/api/runs/${encodeURIComponent(runId)}/events/${encodeURIComponent(eventId)}`, readOptions(generation, signal)),
  raw: (runId: string, eventId: string, generation: string, signal: AbortSignal) =>
    json<{ event: TraceEvent; raw: unknown }>(
      `/api/runs/${encodeURIComponent(runId)}/raw/${encodeURIComponent(eventId)}`, readOptions(generation, signal),
    ),
  search: (runId: string, q: string, after: number, until: number, generation: string, signal: AbortSignal) =>
    json<{ query: string; matches: SearchMatch[]; truncated: boolean; through: number }>(
      `/api/runs/${encodeURIComponent(runId)}/search?q=${encodeURIComponent(q)}&limit=200&after=${after}&until=${until}`,
      readOptions(generation, signal),
    ),
  importHarbor: (file: File) =>
    json<{ results: HarborImportResult[] }>(`/api/import/harbor?name=${encodeURIComponent(file.name)}`, {
      method: 'POST', headers: { 'X-Trace-Review': '1' }, body: file,
    }),
  removeHarbor: (ids: string[]) =>
    json<{ ok: boolean }>('/api/harbor/remove', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Trace-Review': '1' },
      body: JSON.stringify({ ids }),
    }),
  importPath: (path: string) =>
    json<{ imported: number; sessions: SessionSummary[] }>('/api/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Trace-Review': '1' },
      body: JSON.stringify({ path }),
    }),
  quit: () =>
    json<{ ok: boolean }>('/api/quit', {
      method: 'POST',
      headers: { 'X-Trace-Review': '1' },
    }),
  openInBrowser: (url: string) =>
    json<{ ok: boolean }>('/api/open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Trace-Review': '1' },
      body: JSON.stringify({ url }),
    }),
};

type Batch = RunDetail & { type: 'batch'; events: TraceEvent[]; updatedEvents?: TraceEvent[] };
type Frame = Batch | (RunSnapshot & { type: 'reset' });

/** Coalesce updates for one render. Later patches override even unrendered events. */
export function mergeBatches(previous: RunSnapshot, batches: Batch[]): RunSnapshot {
  const { run, spans, fileChanges } = batches[batches.length - 1];
  const updates = new Map<number, TraceEvent>();
  const appended: TraceEvent[] = [];
  let last = previous.events.at(-1)?.seq ?? -1;
  for (const batch of batches) {
    for (const event of batch.events) {
      if (event.seq <= last) continue;
      appended.push(event);
      last = event.seq;
    }
    for (const event of batch.updatedEvents ?? []) updates.set(event.seq, event);
  }
  let events = appended.length ? previous.events.concat(appended) : previous.events;
  if (updates.size) events = events.map((event) => updates.get(event.seq) ?? event);
  return { revision: previous.revision, generation: previous.generation, run, spans, fileChanges, events };
}

export function openStream(
  runId: string,
  revision: string,
  onBatch: (batches: Batch[]) => void,
  onReset: (snapshot: RunSnapshot) => void,
): () => void {
  let es: EventSource | undefined;
  let pause: ReturnType<typeof setTimeout> | undefined;
  let queue: Batch[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  function drain() {
    clearTimeout(timer);
    timer = undefined;
    const batches = queue;
    queue = [];
    return batches;
  }
  function receive(ev: MessageEvent) {
    if (ev.lastEventId) revision = ev.lastEventId;
    const frame: Frame = JSON.parse(ev.data);
    if (frame.type === 'reset') {
      drain();
      onReset(frame);
    } else {
      queue.push(frame);
      timer ??= setTimeout(() => onBatch(drain()), 300);
    }
  }

  // Short app switches stay connected. Before suspending, apply all events
  // through the saved revision so a resumed stream can safely skip a reset.
  function visibilityChanged() {
    clearTimeout(pause);
    if (document.visibilityState === 'hidden') {
      pause = setTimeout(() => {
        es?.close();
        es = undefined;
        if (queue.length) onBatch(drain());
      }, 30_000);
    } else if (!es) {
      es = new EventSource(`/api/runs/${encodeURIComponent(runId)}/stream?revision=${revision}&view=compact`);
      es.onmessage = receive;
    }
  }

  document.addEventListener('visibilitychange', visibilityChanged);
  visibilityChanged();
  return () => {
    document.removeEventListener('visibilitychange', visibilityChanged);
    clearTimeout(pause);
    es?.close();
    drain();
  };
}
