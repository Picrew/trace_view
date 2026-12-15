// @vitest-environment jsdom
/**
 * Live-tail client test: a live run auto-connects to the SSE stream; a
 * simulated batch must append events and refresh run metadata without a
 * reload, and a reset must replace pending batches.
 */
import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTraceFile } from '../src/core/run-builder.js';
import { mergeBatches, openStream } from '../web/src/api.js';
import { stripForTransport } from '../src/server/api.js';
import type { TraceEvent } from '../src/core/schema.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as any).ResizeObserver = class {
  cb: (e: unknown[]) => void;
  constructor(cb: (e: unknown[]) => void) {
    this.cb = cb;
  }
  observe(el: HTMLElement) {
    const height = el.classList?.contains('trajectory') ? 20000 : 40;
    setTimeout(() => this.cb([{ target: el, borderBoxSize: [{ inlineSize: 1400, blockSize: height }] }]), 0);
  }
  unobserve() {}
  disconnect() {}
};
Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 20000 });
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 1400 });

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, timeout = 5000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeout) throw new Error('waitFor timeout');
    await act(async () => {
      await sleep(20);
    });
  }
}

/** Minimal EventSource capture harness. */
class MockEventSource {
  static instances: MockEventSource[] = [];
  url: string;
  onmessage: ((ev: { data: string; lastEventId?: string }) => void) | null = null;
  closed = false;
  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }
  close() {
    this.closed = true;
  }
  emit(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

describe('live tail (SSE client)', () => {
  let container: HTMLDivElement;
  let root: Root;
  const originalFetch = globalThis.fetch;
  const originalES = (globalThis as any).EventSource;
  let handle: Awaited<ReturnType<typeof parseTraceFile>>;
  let snapshots = 0;
  const searchCursors: number[] = [];

  beforeAll(async () => {
    handle = await parseTraceFile(path.join(__dirname, 'fixtures', 'claude-basic.jsonl'));
    (globalThis as any).EventSource = MockEventSource;
    const liveRun = { ...handle.parsed.run, live: true };
    (globalThis as any).fetch = async (url: any): Promise<Response> => {
      const u = decodeURIComponent(String(url));
      const json = (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s });
      if (u === '/api/library') {
        return json({
          sessions: [{ ...liveRun, title: liveRun.title, project: 'proj', filePath: 'x', fileName: 'f', live: true }],
          dirs: { claudeDir: '', codexDir: '', archivedCodexDir: '', extraDirs: [] },
          lastScan: 0,
        });
      }
      if (u === `/api/runs/${liveRun.id}/snapshot?view=compact`) {
        snapshots++;
        return json({ ...handle.parsed, run: liveRun, revision: handle.revision, events: handle.parsed.events.map(stripForTransport) });
      }
      if (u.includes('/search?')) {
        const after = Number(new URL(u, 'http://localhost').searchParams.get('after'));
        searchCursors.push(after);
        const seq = after < 0 ? 1 : 2;
        return json({
          through: seq, truncated: false,
          matches: [{ eventId: 'e' + seq, seq, kind: 'user_message', snippet: 'AFTER RESET' }],
        });
      }
      return json({ error: 'nf' }, 404);
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    const { App } = await import('../web/src/App.js');
    await act(async () => {
      root = createRoot(container);
      root.render(React.createElement(App));
    });
  });

  afterAll(() => {
    act(() => root.unmount());
    (globalThis as any).fetch = originalFetch;
    (globalThis as any).EventSource = originalES;
  });

  it('opens a session and auto-connects to the stream because run is live', async () => {
    await act(async () => {
      (container.querySelector('.session-item') as HTMLElement).click();
    });
    await waitFor(() => container.querySelector('.run-title') !== null);
    expect(container.textContent).toContain('LIVE');
    await waitFor(() => MockEventSource.instances.length > 0);
    const es = MockEventSource.instances[0];
    expect(es.url).toContain(`/api/runs/${encodeURIComponent(handle.parsed.run.id)}/stream`);
    expect(es.url).toContain('revision=' + handle.revision);
    expect(es.closed).toBe(false);
  });

  it('appends streamed events without a reload', async () => {
    const before = snapshots;
    const newEvent: TraceEvent = {
      id: 'e999',
      seq: 999,
      kind: 'user_message',
      text: 'STREAMED PROBE MESSAGE',
      agentId: 'main',
      source: { provider: 'claude-code', rawType: 'user' },
      timestamp: '2026-09-20T10:30:00.000Z',
    };
    await act(async () => {
      MockEventSource.instances[0].emit({
        type: 'batch',
        events: [newEvent],
        run: { ...handle.parsed.run, live: true, stats: { ...handle.parsed.run.stats, events: 29 } },
        spans: handle.parsed.spans,
        fileChanges: handle.parsed.fileChanges,
      });
    });
    await waitFor(() => container.textContent!.includes('STREAMED PROBE MESSAGE'));
    // No refetch of the events list happened — append-only.
    expect(snapshots).toBe(before);
  });

  it('applies later patches to a request created in the same render window', () => {
    const snapshot = { ...handle.parsed, revision: 'initial', events: [] };
    const request = handle.parsed.events.find(e => e.kind === 'turn_boundary')!;
    const frame = { ...handle.parsed, type: 'batch' as const };
    const merged = mergeBatches(snapshot, [
      { ...frame, events: [request] },
      { ...frame, events: [], updatedEvents: [{ ...request, durationMs: 500 }] },
      { ...frame, events: [], updatedEvents: [{ ...request, durationMs: 900 }] },
    ]);
    expect(merged.events).toMatchObject([{ id: request.id, durationMs: 900 }]);
    expect(snapshot.events).toEqual([]);
  });

  it('drops pre-reset batches and still displays the next append', async () => {
    const es = MockEventSource.instances[0];
    const meta = { run: { ...handle.parsed.run, live: true }, spans: [], fileChanges: [] };
    const event = { kind: 'user_message', agentId: 'main', source: { provider: 'claude-code' } };
    await act(async () => {
      es.emit({ ...meta, type: 'batch', events: [{ ...event, id: 'e1000', seq: 1000, text: 'STALE' }] });
      es.emit({ ...meta, type: 'reset', revision: 'new', events: [{ ...event, id: 'e0', seq: 0, text: 'REPLACED' }] });
      es.emit({ ...meta, type: 'batch', events: [{ ...event, id: 'e1', seq: 1, text: 'AFTER RESET' }] });
    });
    await waitFor(() => container.textContent!.includes('AFTER RESET'));
    expect(container.textContent).toContain('REPLACED');
    expect(container.textContent).not.toContain('STALE');
    expect(snapshots).toBe(1);
  });
  it('extends a live search from the last scanned event and keeps the selected match', async () => {
    const input = container.querySelector<HTMLInputElement>('.search-box input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'AFTER');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const count = () => container.querySelector('.search-nav-count')?.textContent;
    await waitFor(() => count() === '1/1');
    await act(async () => {
      MockEventSource.instances[0].emit({
        type: 'batch', run: { ...handle.parsed.run, live: true }, spans: [], fileChanges: [],
        events: [{ id: 'e2', seq: 2, kind: 'user_message', text: 'AFTER AGAIN', agentId: 'main', source: { provider: 'claude-code' } }],
      });
    });
    await waitFor(() => count() === '1/2');
    expect(searchCursors).toEqual([-1, 1]);
  });
});

it('keeps short switches live, flushes pending events before sleep and resumes at the last revision', () => {
  vi.useFakeTimers();
  let visibility: DocumentVisibilityState = 'visible';
  const original = globalThis.EventSource;
  const change = (state: DocumentVisibilityState) => {
    visibility = state;
    document.dispatchEvent(new Event('visibilitychange'));
  };
  const state = vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  globalThis.EventSource = MockEventSource as unknown as typeof EventSource;
  const batches = vi.fn();
  const stop = openStream('test', 'initial', batches, vi.fn());
  try {
    const stream = MockEventSource.instances.at(-1)!;
    change('hidden');
    vi.advanceTimersByTime(20_000);
    change('visible');
    vi.advanceTimersByTime(20_000);
    expect(stream.closed).toBe(false);
    change('hidden');
    vi.advanceTimersByTime(29_950);
    const frame = { type: 'batch', events: [] };
    stream.onmessage?.({ data: JSON.stringify(frame), lastEventId: 'latest' });
    vi.advanceTimersByTime(50);
    expect(stream.closed).toBe(true);
    expect(batches).toHaveBeenCalledWith([frame]);
    change('visible');
    expect(MockEventSource.instances.at(-1)!.url).toContain('revision=latest&view=compact');
  } finally {
    stop();
    globalThis.EventSource = original;
    state.mockRestore();
    vi.useRealTimers();
  }
});
