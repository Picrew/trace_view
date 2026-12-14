import type { ServerResponse } from 'node:http';
import { stat, open } from 'node:fs/promises';
import { Buffer } from 'node:buffer';
import type { ParseHandle } from '../core/run-builder.js';
import { buildDerived } from '../core/run-builder.js';
import { isZstdPath } from '../core/reader.js';
import { statAgyDb } from '../core/agy-projector.js';
import type { TraceEvent } from '../core/schema.js';
import { stripForTransport } from './api.js';

interface Client {
  res: ServerResponse;
}

/**
 * Watches an active trace file and pushes incremental unified events to SSE
 * subscribers. Never mutates the file; tolerant of truncate/rotate (emits
 * `reset` and re-parses from byte 0).
 */
export class RunWatcher {
  private clients = new Set<Client>();
  private watcher: import('node:fs').FSWatcher | null = null;
  private walWatcher: import('node:fs').FSWatcher | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  private reading: Promise<void> | null = null;
  private stopped = false;

  constructor(private handle: ParseHandle) {}

  get subscriberCount(): number {
    return this.clients.size;
  }

  addClient(res: ServerResponse): void {
    // Allow safe restart if this watcher previously went idle when the last
    // subscriber disconnected.
    const wasStopped = this.stopped;
    if (wasStopped) this.stopped = false;

    const client: Client = { res };
    this.clients.add(client);
    res.on('close', () => {
      this.clients.delete(client);
      if (this.clients.size === 0) this.pauseIdle();
    });
    res.on('error', () => {
      this.clients.delete(client);
      if (this.clients.size === 0) this.pauseIdle();
    });
    if (!this.watcher && !this.pollTimer && !this.stopped) this.start();
    if (!this.heartbeat) {
      this.heartbeat = setInterval(() => {
        this.broadcastComment(': ping');
      }, 15_000);
      this.heartbeat.unref?.();
    }
    // Check immediately on reconnect in case lines arrived while idle.
    if (wasStopped) this.scheduleRead();
  }

  /** Force an immediate serialized sync against disk (used by HTTP loads on live runs). */
  async syncNow(): Promise<void> {
    if (this.reading) {
      await this.reading;
      return;
    }
    const p = this.readIncrement(true);
    this.reading = p;
    try {
      await p;
    } finally {
      if (this.reading === p) this.reading = null;
    }
  }

  private start(): void {
    void this.initWatcher();
  }

  private async initWatcher(): Promise<void> {
    const fs = await import('node:fs');
    try {
      this.watcher = fs.watch(this.handle.filePath, { persistent: false }, () => {
        this.scheduleRead();
      });
      this.watcher.on('error', () => {
        this.fallbackToPolling();
      });
    } catch {
      this.fallbackToPolling();
    }
    if (this.handle.adapter.id === 'agy') {
      try {
        this.walWatcher = fs.watch(`${this.handle.filePath}-wal`, { persistent: false }, () => {
          this.scheduleRead();
        });
        this.walWatcher.on('error', () => {
          this.walWatcher?.close();
          this.walWatcher = null;
        });
      } catch {
        /* -wal may not exist yet; pollTimer covers it */
      }
    }
    // Poll as a safety net too — fs.watch can miss changes on network volumes.
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => this.scheduleRead(), 1_000);
      this.pollTimer.unref?.();
    }
  }

  private fallbackToPolling(): void {
    // pollTimer already runs as a safety net; nothing else to do.
  }

  private scheduleRead(): void {
    if (this.stopped || this.clients.size === 0) return;
    if (this.debounceTimer) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.runRead();
    }, 150);
    this.debounceTimer.unref?.();
  }

  private async runRead(): Promise<void> {
    if (this.reading) return;
    const p = this.readIncrement(false);
    this.reading = p;
    try {
      await p;
    } finally {
      if (this.reading === p) this.reading = null;
    }
  }

  private async readIncrement(allowNoClients: boolean): Promise<void> {
    if (this.stopped || (!allowNoClients && this.clients.size === 0)) return;
    const { handle } = this;
    let st: { size: number; mtimeMs: number } | null;
    try {
      st =
        handle.adapter.id === 'agy'
          ? await statAgyDb(handle.filePath)
          : await stat(handle.filePath);
    } catch {
      return; // file vanished; keep clients waiting
    }
    if (!st) return;

    // OpenCode: watched file is the session metadata; messages live in other
    // files. Any rewrite (mtime/size bump) → full re-projection + client reset.
    // .zst: byteOffset counts decompressed bytes and a compressed file can't be
    // appended to, so the same rule applies.
    // agy: a conversation is one SQLite DB (+ optional -wal); steps are
    // written in place, so any size/mtime change → full re-projection.
    if (
      handle.adapter.id === 'opencode' ||
      handle.adapter.id === 'agy' ||
      isZstdPath(handle.filePath)
    ) {
      if (st.mtimeMs !== handle.diskStamp.mtimeMs || st.size !== handle.diskStamp.size) {
        await this.reparseAndReset();
      } else {
        this.touchStat(st);
      }
      return;
    }

    // Truncated / rotated → full re-parse and reset clients.
    if (st.size < handle.byteOffset) {
      await this.reparseAndReset();
      return;
    }
    if (st.size === handle.byteOffset) {
      // Same-size in-place rewrite: mtime changed even though byte count stayed equal.
      if (st.mtimeMs !== handle.diskStamp.mtimeMs) {
        await this.reparseAndReset();
        return;
      }
      this.touchStat(st);
      return;
    }

    const fh = await open(handle.filePath, 'r');
    try {
      const length = st.size - handle.byteOffset;
      const buf = Buffer.alloc(length);
      const { bytesRead } = await fh.read(buf, 0, length, handle.byteOffset);
      const chunk = buf.subarray(0, bytesRead);
      // Byte-level 0x0A scan is UTF-8 safe even if a multi-byte sequence is
      // split across writes; never consume an unterminated trailing line.
      const lastNl = chunk.lastIndexOf(0x0a);
      if (lastNl === -1) return; // still a partial line
      const complete = chunk.subarray(0, lastNl + 1);
      const chunkStart = handle.byteOffset;
      handle.byteOffset += complete.length;

      // Snapshot existing turn_boundary usages before parsing so metadata-only
      // lines (e.g. Codex token_count) that mutate existing boundaries are
      // surfaced to SSE clients too.
      const boundarySnapshots = new Map<number, string>();
      for (const ev of handle.parsed.events) {
        if (ev.kind === 'turn_boundary') {
          boundarySnapshots.set(ev.seq, JSON.stringify(ev.usage ?? null));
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
            note: line.slice(0, 200),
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

      const updatedEvents: TraceEvent[] = [];
      for (const ev of handle.parsed.events) {
        if (ev.kind === 'turn_boundary') {
          const prevSnap = boundarySnapshots.get(ev.seq);
          if (prevSnap !== undefined && prevSnap !== JSON.stringify(ev.usage ?? null)) {
            updatedEvents.push(ev);
          }
        }
      }

      if (newEvents.length > 0) handle.parsed.events.push(...newEvents);
      this.rebuild(st);
      this.broadcast({
        type: 'batch',
        events: newEvents.map(stripForTransport),
        ...(updatedEvents.length > 0 ? { updatedEvents: updatedEvents.map(stripForTransport) } : {}),
        ...this.payload(),
      });
    } finally {
      await fh.close();
    }
  }

  private touchStat(st: { size: number; mtimeMs: number }): void {
    this.handle.diskStamp = { size: st.size, mtimeMs: st.mtimeMs };
    this.handle.parsed.run.fileSizeBytes = st.size;
    this.handle.parsed.run.mtimeMs = st.mtimeMs;
    this.handle.parsed.run.live = Date.now() - st.mtimeMs < 5 * 60 * 1000;
  }

  private rebuild(st: { size: number; mtimeMs: number }): void {
    const { handle } = this;
    handle.diskStamp = { size: st.size, mtimeMs: st.mtimeMs };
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

  private async reparseAndReset(): Promise<void> {
    const { parseTraceFile } = await import('../core/run-builder.js');
    try {
      const preservedTitle =
        this.handle.parsed.run.provider === 'codex' ? this.handle.state.meta.title : undefined;
      const fresh = await parseTraceFile(this.handle.filePath, {
        provider: this.handle.parsed.run.provider,
      });
      if (preservedTitle) {
        fresh.state.meta.title = preservedTitle;
        fresh.parsed.run.title = preservedTitle;
      }
      // Replace the full ParseHandle state atomically — including virtualRaw
      // and ctx so OpenCode / Antigravity raw JSON stays in sync with events.
      this.handle.parsed = fresh.parsed;
      this.handle.adapter = fresh.adapter;
      this.handle.state = fresh.state;
      this.handle.ctx = fresh.ctx;
      this.handle.byteOffset = fresh.byteOffset;
      this.handle.diskStamp = fresh.diskStamp;
      this.handle.parsedAtMs = fresh.parsedAtMs;
      this.handle.virtualRaw = fresh.virtualRaw;
      this.broadcast({ type: 'reset', ...this.payload() });
    } catch {
      /* keep old data on failure */
    }
  }

  private payload(): { run: unknown; spans: unknown; fileChanges: unknown } {
    return {
      run: this.handle.parsed.run,
      spans: this.handle.parsed.spans,
      fileChanges: this.handle.parsed.fileChanges,
    };
  }

  private broadcast(msg: unknown): void {
    const data = `data: ${JSON.stringify(msg)}\n\n`;
    for (const client of this.clients) {
      try {
        client.res.write(data);
      } catch {
        this.clients.delete(client);
      }
    }
  }

  private broadcastComment(comment: string): void {
    for (const client of this.clients) {
      try {
        client.res.write(`${comment}\n\n`);
      } catch {
        this.clients.delete(client);
      }
    }
  }

  /** Pause watchers/timers when the last subscriber disconnects (restartable on reconnect). */
  private pauseIdle(): void {
    this.stopped = true;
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
    // Wake any parked connections.
    for (const client of this.clients) {
      try {
        client.res.end();
      } catch {
        /* ignore */
      }
    }
    this.clients.clear();
  }
}

export interface CacheEntry {
  handle: ParseHandle;
  watcher: RunWatcher | null;
  lastAccess: number;
}

/** LRU cache of fully parsed runs. Evicts idle entries without SSE subscribers. */
export class RunCache {
  private entries = new Map<string, CacheEntry>();

  constructor(private maxEntries = 6) {}

  get(runId: string): CacheEntry | undefined {
    const entry = this.entries.get(runId);
    if (entry) entry.lastAccess = Date.now();
    return entry;
  }

  put(handle: ParseHandle): CacheEntry {
    const existing = this.entries.get(handle.parsed.run.id);
    if (existing) {
      existing.handle = handle;
      existing.lastAccess = Date.now();
      return existing;
    }
    const entry: CacheEntry = { handle, watcher: null, lastAccess: Date.now() };
    this.entries.set(handle.parsed.run.id, entry);
    this.evictIfNeeded();
    return entry;
  }

  private evictIfNeeded(): void {
    if (this.entries.size <= this.maxEntries) return;
    const sorted = [...this.entries.entries()].sort((a, b) => a[1].lastAccess - b[1].lastAccess);
    for (const [id, entry] of sorted) {
      if (this.entries.size <= this.maxEntries) break;
      if (entry.watcher && entry.watcher.subscriberCount > 0) continue; // busy live tail
      entry.watcher?.stop();
      this.entries.delete(id);
    }
  }
}
