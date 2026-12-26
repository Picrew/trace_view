// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { estimateActivity } from '../src/core/run-builder.js';
import type { TimelineSpan, TraceEvent, SessionSummary } from '../src/core/schema.js';
import { dateMatches, libraryRows, matchesSession, sessionsById, sessionLabels, shortId } from '../web/src/library.js';
import { extendsTrajectory, openReading } from '../web/src/navigation.js';
import { forgetReading, restoreReading, saveReading } from '../web/src/readingStore.js';

const event = (timestampMs: number, kind: TraceEvent['kind'] = 'assistant_message', requestIndex = 0) =>
  ({ timestampMs, kind, requestIndex }) as TraceEvent;
const tool = (startMs: number, endMs: number) => ({ startMs, endMs, spanKind: 'tool' }) as TimelineSpan;

describe('review metrics', () => {
  it('excludes waiting between prompts and long silences within a request', () => {
    const day = 86_400_000;
    const events = [event(0, 'turn_boundary'), event(500), event(4000, 'user_message'), event(6000),
      event(day), event(day + 700), event(day * 2, 'turn_boundary', 1), event(day * 2 + 500, 'assistant_message', 1)];
    expect(estimateActivity(events, [])).toBe(3700);
    expect(estimateActivity([event(0, 'turn_boundary'), event(day)], [])).toBeUndefined();
  });

  it('counts overlapping tools and requests once and retains long timed tools', () => {
    expect(estimateActivity([event(0, 'turn_boundary'), event(5000)],
      [tool(6000, 8000), tool(4000, 7000), tool(800, 920), tool(10_000, 610_000)])).toBe(608_000);
    expect(estimateActivity([], [tool(0, 0)])).toBeUndefined();
  });
});

describe('review library and reading state', () => {
  const today = new Date(2026, 11, 26, 14).getTime();
  const session = (id: string, changes = {}) => ({
    id, mtimeMs: today, provider: 'codex', title: 'Same title', project: 'Workspace',
    fileName: 'file.jsonl', models: ['Model-V'], preview: 'Fix Labels', ...changes,
  }) as SessionSummary;

  it('finds by short or full ID, model, prompt and local date', () => {
    const s = session('codex:session-123456:hash');
    expect(shortId(s.id)).toBe('123456');
    for (const term of ['#123456', s.id, 'model-v', 'labels', 'FILE.', 'workspace']) expect(matchesSession(s, term)).toBe(true);
    expect(matchesSession(s, 'no such name')).toBe(false);
    expect(dateMatches(today, 'today', today)).toBe(true);
    expect(dateMatches(today - 86_400_000, 'today', today)).toBe(false);
    expect(dateMatches(today - 86_400_000, '7', today)).toBe(true);
    expect(dateMatches(today - 31 * 86_400_000, '30', today)).toBe(false);
  });

  it('separates copied traces with identical source IDs', () => {
    const copies = [session('codex:same:abcdef'), session('codex:same:def123')];
    const labelFor = sessionLabels(copies);
    expect(copies.map(s => labelFor(s.id))).toEqual(['abcdef', 'def123']);
    expect(copies.filter(s => matchesSession(s, '#abcdef'))).toEqual([copies[0]]);
  });

  it('only keeps a manual rescan position for a matching event prefix', () => {
    const original = [event(1, 'turn_boundary'), event(2, 'user_message')];
    const next = [{ ...original[0], durationMs: 300 }, original[1], event(3)];
    expect(extendsTrajectory(original, next)).toBe(true);
    expect(extendsTrajectory(original, [next[0], event(2, 'error'), event(3)])).toBe(false);
    expect(extendsTrajectory(original, original.slice(1))).toBe(false);
  });

  it('collapses only adjacent same-day, same-provider, same-project titles', () => {
    const sessions = [session('a'), session('b'), session('c', { project: 'other' }), session('d'),
      session('e', { provider: 'pi' }), session('f', { mtimeMs: today - 86_400_000 })];
    expect(libraryRows(sessions, new Set(), false).rows.map(r => r.count)).toEqual([2, 2, 1, 1, 1, 1]);
    const result = libraryRows(sessions, new Set(['a']), false);
    expect(result.rows.map(r => r.session.id)).toEqual(['a', 'c', 'd', 'e', 'f']);
    expect(result.groups.reduce((n, group) => n + group.count, 0)).toBe(5);
    expect(sessionsById(sessions, ['f', 'missing', 'c']).map(s => s.id)).toEqual(['f', 'c']);
  });

  it('restores the same source across reloads without persisting search text or reusing stale event IDs', () => {
    const r = openReading(new Map(), 'demo');
    expect(r.follow).toBe(false);
    expect(openReading(new Map(), 'live', true).follow).toBe(true);
    r.filters.add('errors');
    r.anchor = { key: 'e99', offset: 8 };
    r.timelineCollapsed = true;
    r.selected = 'e99';
    r.search = 'private-word';
    saveReading('demo', 'first', r);
    expect(JSON.stringify(localStorage)).not.toContain(r.search);
    const restored = openReading(new Map(), 'demo');
    restoreReading('demo', 'first', restored);
    expect(restored).toMatchObject({ selected: r.selected, anchor: r.anchor, timelineCollapsed: true, filters: r.filters, search: r.search });
    restoreReading('demo', 'other', restored);
    expect(restored.anchor).toBeUndefined();
    expect(restored.selected).toBeNull();
    forgetReading('demo');
    expect(localStorage.length + sessionStorage.length).toBe(0);
  });
});
