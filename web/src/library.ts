import type { SessionSummary } from './types.js';
import { dateGroup } from './format.js';

export function shortId(id: string) {
  const parts = id.split(':');
  return (parts.length === 3 ? parts[1] : parts.at(-1)!).slice(-6);
}

// Multiple exports can share a provider session ID. Disambiguate those
// copies by the path-derived suffix already present in each library ID.
export function sessionLabels(sessions: SessionSummary[]) {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const { id } of sessions) {
    const label = shortId(id);
    if (seen.has(label)) repeated.add(label);
    seen.add(label);
  }
  return (id: string) => repeated.has(shortId(id)) ? id.slice(-6) : shortId(id);
}

export function matchesSession(s: SessionSummary, term: string): boolean {
  const q = term.trim().toLowerCase();
  if (!q) return true;
  return [s.title, s.provider, s.project, s.fileName, s.gitBranch, s.id, '#' + shortId(s.id), '#' + s.id.slice(-6),
    s.preview, s.harbor?.sessionId, s.harbor?.trajectoryId, s.harbor?.agent, ...s.models]
    .some(value => value?.toLowerCase().includes(q));
}

export function dateMatches(time: number, range: string, now: number) {
  if (!range) return true;
  if (range === 'today') return new Date(time).toDateString() === new Date(now).toDateString();
  return time >= now - Number(range) * 86_400_000;
}

export interface LibraryRow {
  session: SessionSummary;
  group?: string;
  count: number;
}

/** Only group adjacent titles in one calendar day. Keep every session in
 * source order and expanded by default, including when filters change. */
export function libraryRows(sessions: SessionSummary[], collapsed: ReadonlySet<string>, recent: boolean) {
  const rows: LibraryRow[] = [];
  const groups: Array<{ label: string; start: number; count: number }> = [];
  const starts = new Set<number>();
  const block = (s: SessionSummary) => JSON.stringify([s.provider, s.project, s.title, new Date(s.mtimeMs).toDateString()]);
  for (let i = 0; i < sessions.length;) {
    const s = sessions[i];
    const label = recent ? 'Recently opened' : dateGroup(s.mtimeMs);
    let group = groups.at(-1);
    if (group?.label !== label) {
      group = { label, start: rows.length, count: 0 };
      groups.push(group);
      starts.add(rows.length);
    }
    let end = i + 1;
    const key = block(s);
    while (end < sessions.length && block(sessions[end]) === key) end++;
    const multiple = end - i > 1;
    const stop = multiple && collapsed.has(s.id) ? i + 1 : end;
    for (let j = i; j < stop; j++) {
      rows.push({ session: sessions[j], group: multiple ? s.id : undefined, count: end - i });
      group.count++;
    }
    i = end;
  }
  return { rows, groups, starts };
}

export function sessionsById(sessions: SessionSummary[], ids: string[]) {
  const map = new Map(sessions.map(s => [s.id, s]));
  return ids.map(id => map.get(id)).filter((s): s is SessionSummary => !!s);
}
