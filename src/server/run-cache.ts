import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { watch } from 'node:fs';
import { open } from 'node:fs/promises';
import { Buffer } from 'node:buffer';
import type { ParseHandle } from '../core/run-builder.js';
import { buildDerived, parseTraceFile } from '../core/run-builder.js';
import { isZstdPath, OVERLAP_BYTES } from '../core/reader.js';
import { fileStamp, sameSource, sourceStamp, type SourceStamp } from '../core/source-stamp.js';
import type { TraceEvent } from '../core/schema.js';
import { truncate } from '../core/util.js';
import { estimateEvents } from './event-size.js';
import { runSnapshot, stripForTransport, transportEvents } from './api.js';

/**
 * Watches an active trace file and pushes incremental unified events to SSE
 * subscribers. Never mutates the file; tolerant of truncate/rotate (emits
 * `reset` and re-parses from byte 0).
 */
export class RunWatcher {
  private clients = new Map<ServerResponse, boolean>();
  private watcher: import('node:fs').FSWatcher | null = null;
  private walWatcher: import('node:fs').FSWatcher | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  private reading: Promise<void> | null = null;

  constructor(
    private handle: ParseHandle,
    private onChange: (appended?: TraceEvent[]) => void,
    private onIdle: () => void,
  ) {}

  get subscriberCount(): number {
    return this.clients.size;
  }

  addClient(res: ServerResponse, compact = false): void {
    this.clients.set(res, compact);
    const remove = () => {
      if (this.clients.delete(res) && !this.clients.size) {
        this.pauseIdle();
        this.onIdle();
      }
    };
    res.once('close', remove);
    res.once('error', remove);
    if (this.clients.size === 1) {
      this.start();
      this.heartbeat = setInterval(() => this.broadcast(() => ': ping\n\n'), 15_000);
      this.heartbeat.unref();
      this.scheduleRead();
    }
  }

  /** Both HTTP reads and fs notifications join the same in-flight sync. */
  syncNow(stamp?: SourceStamp): Promise<void> {
    this.reading ??= this.readIncrement(stamp).finally(() => { this.reading = null; });
    return this.reading;
  }

  private start(): void {
    const listen = (file: string) => {
      try {
        const watcher = watch(file, { persistent: false }, () => this.scheduleRead());
        watcher.on('error', () => watcher.close());
        return watcher;
      } catch {
        return null; // File or WAL not present yet. Polling remains active.
      }
    };
    this.watcher = listen(this.handle.filePath);
    if (this.handle.adapter.id === 'agy') this.walWatcher = listen(this.handle.filePath + '-wal');
    // Poll as a safety net too — fs.watch can miss changes on network volumes.
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => this.scheduleRead(), 1_000);
      this.pollTimer.unref?.();
    }
  }

  private scheduleRead(): void {
    if (!this.clients.size || this.debounceTimer) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      // A writer can be replacing files mid-read. The next poll retries.
      void this.syncNow().catch(() => {});
    }, 150);
    this.debounceTimer.unref?.();
  }

  private async readIncrement(stamp?: SourceStamp): Promise<void> {
    const { handle } = this;
    let st = stamp ?? await sourceStamp(handle.filePath, handle.adapter.id);
    if (!st) return; // A rotation can briefly remove the file.
    if (sameSource(st, handle.diskStamp)) {
      this.touchStat(st);
      return;
    }
    // Only plain JSONL on the same inode is appendable.
    if (handle.virtualRaw !== undefined || isZstdPath(handle.filePath)) {
      await this.reparseAndReset(st);
      return;
    }

    const fh = await open(handle.filePath, 'r');
    try {
      st = fileStamp(await fh.stat());
      if (st.identity !== handle.diskStamp.identity || st.size <= handle.diskStamp.size) {
        await this.reparseAndReset(st);
        return;
      }
      // Check the overlap in the same read as the new data. A single writer
      // can truncate and regrow the file between two watcher notifications.
      const start = handle.byteOffset - handle.overlap.length;
      const buf = Buffer.alloc(st.size - start);
      const { bytesRead } = await fh.read(buf, 0, buf.length, start);
      if (!buf.subarray(0, handle.overlap.length).equals(handle.overlap)) {
        await this.reparseAndReset(st);
        return;
      }
      const chunk = buf.subarray(handle.overlap.length, bytesRead);
      // Byte-level 0x0A scan is UTF-8 safe even if a multi-byte sequence is
      // split across writes; never consume an unterminated trailing line.
      const lastNl = chunk.lastIndexOf(0x0a);
      if (lastNl === -1) return; // still a partial line
      const complete = chunk.subarray(0, lastNl + 1);
      const chunkStart = handle.byteOffset;
      handle.byteOffset += complete.length;
      const end = handle.byteOffset - start;
      handle.overlap = Buffer.from(buf.subarray(Math.max(0, end - OVERLAP_BYTES), end));

      // Parsing updates usage, while buildDerived updates request duration.
      const boundarySnapshots = new Map<number, string>();
      for (const ev of handle.parsed.events) {
        if (ev.kind === 'turn_boundary') {
          boundarySnapshots.set(ev.seq, JSON.stringify([ev.usage, ev.durationMs]));
        }
      }

      const newEvents: TraceEvent[] = [];
      let parsedLines = 0;
      let lineStart = 0;
      let nlIdx: number;
      while ((nlIdx = complete.indexOf(0x0a, lineStart)) !== -1) {
        const lineBuf = complete.subarray(lineStart, nlIdx);
        const loc = { offset: chunkStart + lineStart, length: lineBuf.length };
        lineStart = nlIdx + 1;
        const line = lineBuf.toString('utf8');
        if (!line.trim()) continue;
        parsedLines++;
        let obj: unknown;
        try {
          obj = JSON.parse(line);
        } catch {
          handle.state.meta.badLines += 1;
          newEvents.push({
            id: `e${handle.state.seq}`,
            seq: handle.state.seq++,
            kind: 'unknown',
            agentId: 'main',
            timestampMs: undefined,
            source: { provider: handle.adapter.id, rawType: 'broken-line' },
            loc,
            note: truncate(line, 200).text,
          });
          continue;
        }
        try {
          newEvents.push(...handle.adapter.parseLine(obj, loc, handle.state, handle.ctx));
        } catch (err) {
          handle.state.meta.warnings.push(`parse error during tail: ${(err as Error).message}`);
        }
      }

      if (parsedLines === 0) {
        this.touchStat(st);
        return;
      }

      if (newEvents.length > 0) handle.parsed.events.push(...newEvents);
      this.rebuild(st);
      const updatedEvents: TraceEvent[] = [];
      for (const ev of handle.parsed.events) {
        if (ev.kind === 'turn_boundary') {
          const prevSnap = boundarySnapshots.get(ev.seq);
          if (prevSnap !== undefined && prevSnap !== JSON.stringify([ev.usage, ev.durationMs])) {
            updatedEvents.push(ev);
          }
        }
      }

      this.onChange(newEvents);
      this.broadcast((compact) => this.frame({
        type: 'batch',
        events: transportEvents(newEvents, compact),
        ...(updatedEvents.length > 0 ? { updatedEvents: updatedEvents.map(stripForTransport) } : {}),
        ...this.payload(),
      }));
    } finally {
      await fh.close();
    }
  }

  private touchStat(st: SourceStamp): void {
    this.handle.diskStamp = st;
    this.handle.parsed.run.fileSizeBytes = st.size;
    this.handle.parsed.run.mtimeMs = st.mtimeMs;
    this.handle.parsed.run.live = Date.now() - st.mtimeMs < 5 * 60 * 1000;
  }

  private rebuild(st: SourceStamp): void {
    const { handle } = this;
    handle.diskStamp = st;
    handle.revision = randomUUID();
    handle.parsed = buildDerived({
      provider: handle.parsed.run.provider,
      filePath: handle.parsed.run.filePath,
      fileName: handle.parsed.run.fileName,
      fileSizeBytes: st.size,
      mtimeMs: st.mtimeMs,
      events: handle.parsed.events,
      state: handle.state,
    });
  }

  private async reparseAndReset(st: SourceStamp): Promise<void> {
    const provider = this.handle.adapter.id;
    const fresh = await parseTraceFile(this.handle.filePath, { provider, stamp: st });
    const title = this.handle.state.meta.title;
    if (provider === 'codex' && title && fresh.parsed.run.id === this.handle.parsed.run.id) {
      fresh.state.meta.title = title;
      fresh.parsed.run.title = title;
    }
    const replaced = st.identity !== this.handle.diskStamp.identity;
    Object.assign(this.handle, fresh);
    // fs.watch follows the original inode. Projected sources use polling too.
    if (replaced && !fresh.virtualRaw && this.clients.size) {
      this.watcher?.close();
      this.start();
    }
    this.onChange();
    this.broadcast((compact) => this.frame({ type: 'reset', ...runSnapshot(fresh, compact) }));
  }

  private payload() {
    return {
      run: this.handle.parsed.run,
      spans: this.handle.parsed.spans,
      fileChanges: this.handle.parsed.fileChanges,
    };
  }

  private frame(msg: unknown): string {
    return 'id: ' + this.handle.revision + '\ndata: ' + JSON.stringify(msg) + '\n\n';
  }

  sendSnapshot(res: ServerResponse): void {
    res.write(this.frame({ type: 'reset', ...runSnapshot(this.handle, this.clients.get(res)) }));
  }

  sendDelta(res: ServerResponse, events: TraceEvent[]): void {
    res.write(this.frame({ type: 'batch', events: transportEvents(events, !!this.clients.get(res)), ...this.payload() }));
  }

  private broadcast(build: (compact: boolean) => string): void {
    // Serialize at most once per format, and only for connected clients.
    let compactFrame: string | undefined;
    let fullFrame: string | undefined;
    for (const [response, compact] of this.clients) {
      response.write(compact ? (compactFrame ??= build(true)) : (fullFrame ??= build(false)));
    }
  }

  /** Pause watchers/timers when the last subscriber disconnects (restartable on reconnect). */
  private pauseIdle(): void {
    this.watcher?.close();
    this.watcher = null;
    this.walWatcher?.close();
    this.walWatcher = null;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = null;
  }

  stop(): void {
    this.pauseIdle();
    for (const response of this.clients.keys()) response.end();
    this.clients.clear();
  }
}

export interface CacheEntry {
  handle: ParseHandle;
  watcher: RunWatcher;
  estimatedBytes: number;
  expiry: NodeJS.Timeout;
}

function estimateRun(handle: ParseHandle): number {
  return (handle.virtualRaw?.byteLength ?? 0) + estimateEvents(handle.parsed.events);
}

/** Soft LRU limits. Protect live streams and the run being opened, including
 * a single oversized trace. Idle handles also expire without further traffic. */
export class RunCache {
  private entries = new Map<string, CacheEntry>();
  private pending = new Map<string, Promise<CacheEntry>>();

  constructor(private maxEntries = 6, private maxBytes = 128 * 1024 * 1024, private idleMs = 5 * 60_000) {}

  get(runId: string): CacheEntry | undefined {
    const entry = this.entries.get(runId);
    if (entry) {
      this.entries.delete(runId);
      this.entries.set(runId, entry);
      entry.expiry.refresh();
    }
    return entry;
  }

  delete(runId: string): void {
    const entry = this.entries.get(runId);
    if (!entry) return;
    this.entries.delete(runId);
    clearTimeout(entry.expiry);
    entry.watcher.stop();
  }

  clear(): void {
    for (const id of this.entries.keys()) this.delete(id);
  }

  load(runId: string, parse: () => Promise<ParseHandle>): Promise<CacheEntry> {
    const pending = this.pending.get(runId);
    if (pending) return pending;
    const loading = parse().then((handle) => this.put(handle)).finally(() => this.pending.delete(runId));
    this.pending.set(runId, loading);
    return loading;
  }

  put(handle: ParseHandle): CacheEntry {
    const id = handle.parsed.run.id;
    const existing = this.get(id);
    if (existing) return existing;

    const watcher = new RunWatcher(handle, (appended) => {
      entry.estimatedBytes = appended ? entry.estimatedBytes + estimateEvents(appended) : estimateRun(handle);
      this.trim();
    }, () => {
      entry.expiry.refresh();
      this.trim();
    });
    const expiry = setTimeout(() => {
      if (!watcher.subscriberCount) this.delete(id);
    }, this.idleMs).unref();
    const entry = { handle, watcher, estimatedBytes: estimateRun(handle), expiry };
    this.entries.set(id, entry);
    this.trim(entry);
    return entry;
  }

  private trim(opening?: CacheEntry): void {
    let bytes = 0;
    for (const entry of this.entries.values()) bytes += entry.estimatedBytes;
    for (const [id, entry] of this.entries) {
      if (this.entries.size <= this.maxEntries && bytes <= this.maxBytes) break;
      if (entry === opening || entry.watcher.subscriberCount) continue;
      bytes -= entry.estimatedBytes;
      this.delete(id);
    }
  }
}
