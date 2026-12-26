import type { Reading } from './navigation.js';

// Save identifiers and UI state only. No prompt, output, or search text in
// persistent storage. Storage can be unavailable in private browser windows.
const prefix = 'trace-review:';
export function readSetting<T>(name: string, fallback: T): T {
  try {
    const value = localStorage.getItem(prefix + name);
    return value ? JSON.parse(value) ?? fallback : fallback;
  } catch { return fallback; }
}
export function writeSetting(name: string, value: unknown) {
  try {
    if (value == null) localStorage.removeItem(prefix + name);
    else localStorage.setItem(prefix + name, JSON.stringify(value));
  } catch { /* The current window still has the in-memory state. */ }
}

export function readIds(name: string): string[] {
  const ids = readSetting<unknown>(name, []);
  return Array.isArray(ids) ? ids.filter(id => typeof id === 'string') : [];
}

interface StoredReading {
  generation: string;
  anchor?: Reading['anchor'];
  follow: boolean;
  filters: string[];
  expanded: string[];
  reasoningOpen: string[];
  timelineCollapsed?: boolean;
  selected: string | null;
  inspectorOpen: boolean;
  filesOpen: boolean;
}

export function saveReading(id: string, generation: string, r: Reading) {
  const { anchor, follow, selected, inspectorOpen, filesOpen, timelineCollapsed } = r;
  writeSetting('position:' + id, {
    generation, anchor, follow, selected, inspectorOpen, filesOpen, timelineCollapsed,
    filters: [...r.filters], expanded: [...r.expanded], reasoningOpen: [...r.reasoningOpen],
  } satisfies StoredReading);
  try {
    const key = prefix + 'search:' + id;
    if (r.search) sessionStorage.setItem(key, JSON.stringify({ query: r.search, matchId: r.matchId, generation }));
    else sessionStorage.removeItem(key);
  } catch { /* Optional tab-local query. */ }
}

export function restoreReading(id: string, generation: string, r: Reading) {
  if (r.generation === generation && r.generation) return;
  const saved = readSetting<StoredReading | null>('position:' + id, null);
  if (saved && !r.generation && saved.generation === generation) {
    const ids = (value: unknown) => new Set<string>(Array.isArray(value) ? value.filter(v => typeof v === 'string') : []);
    const { anchor, selected, inspectorOpen, filesOpen, follow, timelineCollapsed } = saved;
    Object.assign(r, {
      anchor, selected, inspectorOpen, filesOpen, follow, timelineCollapsed,
      filters: ids(saved.filters), expanded: ids(saved.expanded), reasoningOpen: ids(saved.reasoningOpen),
    });
    try {
      const stored = JSON.parse(sessionStorage.getItem(prefix + 'search:' + id) ?? 'null');
      if (stored?.generation === generation && typeof stored.query === 'string') {
        r.search = stored.query;
        r.matchId = stored.matchId;
      }
    } catch { /* Invalid or unavailable tab state. */ }
  } else if (r.generation && r.generation !== generation) {
    // A rewritten file may reuse sequence numbers for unrelated events.
    r.selected = null;
    r.anchor = r.back = r.matchId = undefined;
    r.inspectorOpen = false;
    r.expanded.clear();
    r.reasoningOpen.clear();
  }
  r.generation = generation;
}

export function forgetReading(id: string) {
  writeSetting('position:' + id, null);
  try { sessionStorage.removeItem(prefix + 'search:' + id); } catch { /* optional */ }
}
