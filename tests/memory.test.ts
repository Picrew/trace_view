import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseTraceFile, type ParseHandle } from '../src/core/run-builder.js';
import { readJsonlLines } from '../src/core/reader.js';
import { toolSummary, truncate } from '../src/core/util.js';
import { runSnapshot, stripForTransport, transportEvents } from '../src/server/api.js';
import { RunCache } from '../src/server/run-cache.js';

let fixture: ParseHandle;
beforeAll(async () => { fixture = await parseTraceFile(resolve('tests/fixtures/claude-basic.jsonl')); });

function run(id: string, bytes = 0): ParseHandle {
  const parsed = { ...fixture.parsed, run: { ...fixture.parsed.run, id }, events: [] };
  return { ...fixture, parsed, virtualRaw: Buffer.alloc(bytes) };
}

function subscriber() {
  return Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() });
}

describe('parsed run memory limits', () => {
  let cache: RunCache;
  afterEach(() => {
    cache.clear();
    vi.useRealTimers();
  });

  it('evicts by recency even for requests in the same millisecond', () => {
    vi.useFakeTimers();
    cache = new RunCache(2);
    cache.put(run('a'));
    cache.put(run('b'));
    cache.get('a');
    cache.put(run('c'));
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBeDefined();
  });

  it('counts virtual buffers, keeping a single oversized run available', () => {
    cache = new RunCache(6, 100);
    cache.put(run('a', 60));
    cache.put(run('b', 60));
    expect(cache.get('a')).toBeUndefined();
    cache.put(run('c', 120));
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('c')).toBeDefined();
  });

  it('renews idle expiry and releases entries without any more requests', () => {
    vi.useFakeTimers();
    cache = new RunCache(6, 100, 100);
    cache.put(run('a'));
    vi.advanceTimersByTime(80);
    cache.get('a');
    vi.advanceTimersByTime(80);
    expect(cache.get('a')).toBeDefined();
    vi.advanceTimersByTime(101);
    expect(cache.get('a')).toBeUndefined();
  });

  it('protects active streams and trims the cache after the last disconnect', () => {
    vi.useFakeTimers();
    cache = new RunCache(1, 100, 50);
    const client = subscriber();
    cache.put(run('a')).watcher.addClient(client as unknown as ServerResponse);
    vi.advanceTimersByTime(60);
    cache.put(run('b'));
    expect(cache.get('b')).toBeDefined();
    expect(client.end).not.toHaveBeenCalled();
    client.emit('close');
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')).toBeDefined();
  });

  it('joins concurrent parses and allows retry after failure', async () => {
    cache = new RunCache();
    const parse = vi.fn().mockRejectedValueOnce(new Error('failed')).mockResolvedValue(run('a'));
    await expect(cache.load('a', parse)).rejects.toThrow('failed');
    const [a, b] = await Promise.all([cache.load('a', parse), cache.load('a', parse)]);
    expect(a).toBe(b);
    expect(parse).toHaveBeenCalledTimes(2);
  });

  it('updates the budget on live appends and sends both formats on append and reset', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tr-append-'));
    const file = join(dir, 'trace.jsonl');
    const line = (payload: unknown) => JSON.stringify({ type: 'response_item', payload }) + '\n';
    const output = line({ type: 'function_call_output', call_id: 'c', output: 'large'.repeat(300) });
    cache = new RunCache(6, 5000);
    try {
      await writeFile(file, line({ type: 'function_call', name: 'exec_command', call_id: 'c', arguments: '{}' }));
      const handle = await parseTraceFile(file, { provider: 'codex' });
      cache.put(run('old', 1000));
      const entry = cache.put(handle);
      const initial = entry.estimatedBytes;
      const full = subscriber(), compact = subscriber();
      entry.watcher.addClient(full as unknown as ServerResponse);
      entry.watcher.addClient(compact as unknown as ServerResponse, true);
      await appendFile(file, output);
      await entry.watcher.syncNow();
      expect(entry.estimatedBytes).toBeGreaterThan(initial);
      expect(cache.get('old')).toBeUndefined();
      expect(full.write.mock.calls[0][0]).toContain('largelarge');
      expect(compact.write.mock.calls[0][0]).toContain('"detailsDeferred":true');
      expect(compact.write.mock.calls[0][0]).not.toContain('largelarge');
      const grown = entry.estimatedBytes;
      await writeFile(file, output);
      await entry.watcher.syncNow();
      expect(entry.estimatedBytes).toBeLessThan(grown);
      expect(full.write.mock.calls.at(-1)![0]).toContain('largelarge');
      expect(compact.write.mock.calls.at(-1)![0]).toContain('"type":"reset"');
      expect(compact.write.mock.calls.at(-1)![0]).not.toContain('largelarge');
    } finally {
      cache.clear();
      await rm(dir, { recursive: true });
    }
  });
});

describe('previews and compact transport', () => {
  it('preserves UTF-16 cut points and string summaries', () => {
    const text = '你好😀'.repeat(5000);
    for (const n of [0, 3, 42, 1024, Infinity]) expect(truncate(text, n).text).toBe(text.slice(0, n));
    expect(toolSummary('exec', 'ls')).toBe('exec ls');
  });

  it('defers large nested arguments and diffs without changing full snapshots or inline details', () => {
    const call = fixture.parsed.events.find(e => e.kind === 'tool_call')!;
    const result = fixture.parsed.events.find(e => e.kind === 'tool_result')!;
    const large = '内容'.repeat(600);
    const events = [
      call,
      { ...call, input: { nested: [large] } },
      { ...result, structuredPatch: [{ hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [large] }] }] },
    ];
    const compact = transportEvents(events, true);
    expect(compact[0]).toEqual(stripForTransport(call));
    expect(compact[1]).toMatchObject({ summary: call.summary, detailsDeferred: true });
    expect(compact[2]).toMatchObject({ callId: result.callId, detailsDeferred: true });
    expect(JSON.stringify(compact)).not.toContain(large);
    expect(runSnapshot({ ...fixture, parsed: { ...fixture.parsed, events } }).events).toEqual(events.map(stripForTransport));
  });

  it('keeps byte offsets across several chunks, a split UTF-8 character and an incomplete tail', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tr-chunks-'));
    const file = join(dir, 'large.jsonl');
    try {
      const text = 'a'.repeat(1024 * 1024 - 1) + '🧪' + '字'.repeat(800_000);
      const offset = Buffer.byteLength(text) + 1;
      await writeFile(file, text + '\n\n尾');
      const lines = [];
      for await (const line of readJsonlLines(file)) lines.push(line);
      expect(lines[0].text).toBe(text);
      expect(lines.slice(1)).toEqual([
        { offset, length: 0, text: '', terminated: true },
        { offset: offset + 1, length: 3, text: '尾', terminated: false },
      ]);
      const complete = [];
      for await (const line of readJsonlLines(file, { requireCompleteLastLine: true })) complete.push(line.offset);
      expect(complete).toEqual([0, offset]);
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
