import { describe, expect, it } from 'vitest';
import type { ToolCallEvent, ToolResultEvent, TraceEvent } from '../src/core/schema.js';
import { bookmark, filterEvents, openReading, successfulRepeats, type Reading } from '../web/src/navigation.js';
import { buildRows, expandRows, rowIndexByEvent } from '../web/src/rows.js';

const base = { agentId: 'main', source: { provider: 'codex' as const } };
function call(seq: number, overrides: Partial<ToolCallEvent> = {}): ToolCallEvent {
  return {
    ...base, kind: 'tool_call', seq, id: `e${seq}`, callId: `c${seq}`, toolName: 'exec_command',
    toolCategory: 'bash', input: { cmd: 'npm test' }, summary: 'npm test', ...overrides,
  };
}
function result(seq: number, call: number, code?: number): ToolResultEvent {
  return {
    ...base, kind: 'tool_result', seq, id: `e${seq}`, callId: `c${call}`, resultKind: 'bash',
    isError: code === undefined ? undefined : code !== 0, exitCode: code,
  };
}

describe('trace navigation', () => {
  const events: TraceEvent[] = [
    call(0), call(1, { toolCategory: 'write' }), result(2, 1, 0), result(3, 0, 1),
    { ...base, kind: 'error', id: 'e4', seq: 4, message: 'failed' }, result(5, 99, 1),
  ];
  const ids = (...active: string[]) => filterEvents(events, new Set(active)).map(e => e.id);

  it('keeps failed calls, standalone errors and orphan results in source order', () => {
    expect(ids('errors')).toEqual(['e0', 'e3', 'e4', 'e5']);
    expect(buildRows(filterEvents(events, new Set(['errors'])))[0]).toMatchObject({
      kind: 'tool', pair: { call: events[0], result: events[3] },
    });
  });

  it('pairs in both directions without duplicate events for overlapping filters', () => {
    expect(ids('bash', 'errors')).toEqual(ids('errors'));
    expect(ids('edit')).toEqual(['e1', 'e2']);
    expect(ids('edit', 'errors')).toEqual(ids());
    expect(filterEvents(events, new Set())).toBe(events);
  });

  it('resolves either half of the pair to the open child and back to the closed group', () => {
    const groups = buildRows(Array.from({ length: 1000 }, (_, i) => [call(2 * i), result(2 * i + 1, 2 * i)]).flat());
    expect(groups).toHaveLength(1);
    const key = groups[0].key;
    expect(rowIndexByEvent(groups).get('e701')).toBe(0);
    const rows = expandRows(groups, new Set([key]));
    expect(rows).toHaveLength(1001);
    expect(rowIndexByEvent(rows).get('e700')).toBe(351);
    expect(rowIndexByEvent(rows).get('e701')).toBe(351);
    expect(rows[351]).toMatchObject({ kind: 'tool', key: 'e700', flat: true });
    expect(expandRows(groups, new Set())).toBe(groups);
  });

  it('does not transfer expansion to a different group after filtering', () => {
    const calls = [call(1), call(2), call(3), call(4), call(5)];
    const key = buildRows(calls)[0].key;
    expect(expandRows(buildRows(calls.slice(1)), new Set([key]))).toHaveLength(1);
  });

  it('links only a later execution with identical arguments and a confirmed zero exit', () => {
    const trace = [
      call(0), call(1), result(2, 0, 1), result(3, 1, 0),
      call(4, { input: { cmd: 'npm test', cwd: '/other' } }), result(5, 4, 0),
      call(6), result(7, 6), call(8, { agentId: 'another' }), result(9, 8, 0),
      call(10), result(11, 10, 0), call(12), result(13, 12, 0),
    ];
    expect([...successfulRepeats(trace)]).toEqual([['e2', 'e11']]);
  });

  it('does not infer success from truncated inputs or interrupted output', () => {
    expect(successfulRepeats([
      call(0), result(1, 0, 1), call(2, { truncated: true }), result(3, 2, 0),
      call(4), { ...result(5, 4, 0), interrupted: true },
    ]).size).toBe(0);
  });

  it('preserves the original filter and position independently of subsequent navigation', () => {
    const reading = openReading(new Map(), 'one');
    reading.filters.add('user');
    reading.anchor = { key: 'e4', offset: 18 };
    const back = bookmark(reading);
    reading.filters = new Set();
    reading.anchor = { key: 'e7', offset: 0 };
    expect(back.filters.has('user')).toBe(true);
    expect(back.anchor).toEqual({ key: 'e4', offset: 18 });
  });

  it('retains only 20 recently visited sessions in the window', () => {
    const history = new Map<string, Reading>();
    openReading(history, '0').search = 'query';
    for (let i = 1; i < 20; i++) openReading(history, String(i));
    expect(openReading(history, '0').search).toBe('query');
    openReading(history, '20');
    expect(history.size).toBe(20);
    expect(history.has('1')).toBe(false);
    expect(history.has('0')).toBe(true);
  });
});
