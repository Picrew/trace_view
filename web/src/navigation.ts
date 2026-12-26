import type { ToolCallEvent, TraceEvent } from './types.js';

export function isFailure(e: TraceEvent): boolean {
  return e.kind === 'error' || (e.kind === 'tool_result' && !!e.isError);
}

function matchesFilter(e: TraceEvent, active: ReadonlySet<string>): boolean {
  switch (e.kind) {
    case 'tool_call': {
      const category = e.toolCategory === 'write' ? 'edit' : e.toolCategory === 'glob' ? 'grep' : e.toolCategory;
      return active.has('tools') || active.has(category);
    }
    case 'tool_result':
      return active.has('tools') || (active.has('errors') && !!e.isError);
    case 'user_message': return active.has('user');
    case 'assistant_message': return active.has('assistant');
    case 'synthetic_message': return active.has('synthetic');
    case 'error': return active.has('errors');
    case 'turn_boundary': return active.has('requests');
    case 'unknown': return active.has('system');
    case 'file_change': return active.has('edit') || active.has('tools');
    default: return active.has(e.kind);
  }
}

/** Either half selects the entire pair. Preserve source order, including orphan results. */
export function filterEvents(events: TraceEvent[], active: ReadonlySet<string>): TraceEvent[] {
  if (!active.size) return events;
  const pairs = new Set<string>();
  for (const e of events) {
    if ((e.kind === 'tool_call' || e.kind === 'tool_result') && matchesFilter(e, active)) pairs.add(e.callId);
  }
  return events.filter(e => e.kind === 'tool_call' || e.kind === 'tool_result'
    ? pairs.has(e.callId)
    : matchesFilter(e, active));
}

// Match complete arguments only. Identical summaries can hide different
// commands, directories or flags, and overlapping calls aren't retries.
export function successfulRepeats(events: TraceEvent[]): Map<string, string> {
  const calls = new Map<string, ToolCallEvent>();
  const pending = new Map<string, { id: string; seq: number }[]>();
  const links = new Map<string, string>();
  for (const e of events) {
    if (e.kind === 'tool_call' && e.toolCategory === 'bash' && e.input && !e.truncated) {
      calls.set(e.callId, e);
    }
    if (e.kind !== 'tool_result') continue;
    const call = calls.get(e.callId);
    if (!call) continue;
    calls.delete(e.callId);
    if (!e.isError && (!pending.size || e.exitCode !== 0 || e.interrupted)) continue;
    const key = JSON.stringify([call.agentId, call.toolName, call.input]);
    const failures = pending.get(key);
    if (e.isError) {
      const failure = { id: e.id, seq: e.seq };
      if (failures) failures.push(failure);
      else pending.set(key, [failure]);
    } else if (failures) {
      for (const failure of failures) {
        if (failure.seq < call.seq) links.set(failure.id, e.id);
      }
      const later = failures.filter(f => f.seq >= call.seq);
      if (later.length) pending.set(key, later);
      else pending.delete(key);
    }
  }
  return links;
}

export interface Anchor {
  key: string;
  offset: number;
}

export interface Location {
  filters: Set<string>;
  anchor?: Anchor;
  selected: string | null;
  follow: boolean;
}

export function bookmark({ filters, selected, anchor, follow }: Location): Location {
  return { filters, selected, anchor, follow };
}

export interface Reading extends Location {
  back?: Location;
  search: string;
  matchId?: string;
  inspectorOpen: boolean;
  filesOpen: boolean;
  expanded: Set<string>;
  reasoningOpen: Set<string>;
  timelineCollapsed?: boolean;
  generation?: string;
}

export type Jump = { id: string } | { restore: Location };

/** Keep only UI state for the most recent sessions in this window. */
export function openReading(history: Map<string, Reading>, id: string, live = false): Reading {
  const reading = history.get(id) ?? {
    filters: new Set<string>(), selected: null, follow: live, search: '',
    inspectorOpen: false, filesOpen: false, expanded: new Set<string>(), reasoningOpen: new Set<string>(),
  };
  history.delete(id);
  history.set(id, reading);
  if (history.size > 20) history.delete(history.keys().next().value!);
  return reading;
}

/** Manual rescans replace the snapshot. Carry over UI positions only if the
 * visible event sequence stayed intact. A request's metrics may have grown.
 * The new snapshot still owns all details, including deferred payloads. */
export function extendsTrajectory(previous: TraceEvent[], next: TraceEvent[]) {
  if (!previous.length || next.length <= previous.length) return false;
  const stable = (e: TraceEvent) => {
    if (e.kind !== 'turn_boundary') return e;
    const { durationMs, usage, ...request } = e;
    return request;
  };
  return previous.every((e, i) => JSON.stringify(stable(e)) === JSON.stringify(stable(next[i])));
}
