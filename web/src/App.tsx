import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SessionSummary } from './types.js';
import { api, mergeBatches, openStream, type RunSnapshot, type SearchMatch } from './api.js';
import { useTraceSearch } from './useTraceSearch.js';
import { SessionLibrary } from './components/SessionLibrary.js';
import { RunHeader } from './components/RunHeader.js';
import { Timeline } from './components/Timeline.js';
import { FilterBar, type FilterState } from './components/FilterBar.js';
import { Trajectory } from './components/Trajectory.js';
import { Inspector } from './components/Inspector.js';
import { FilesPanel } from './components/FilesPanel.js';
import { fmtBytes } from './format.js';
import { IconClose, IconExternal, IconLock, IconPower, IconTraceMark } from './components/Icons.js';

export function App(): JSX.Element {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Set by the native macOS shell (injected user script) — enables the
  // "open this view in the browser" entry that the shell provides.
  const [shellMode] = useState(() => (window as any).__TRACE_REVIEW_APP__ === true);
  const [snapshot, setSnapshot] = useState<RunSnapshot | null>(null);
  const [liveSource, setLiveSource] = useState<{ id: string; revision: string } | null>(null);
  const { run, events = [], spans = [], fileChanges = [] } = snapshot ?? {};
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [autoScrollSeq, setAutoScrollSeq] = useState(0);
  const [filters, setFilters] = useState<FilterState>({ active: new Set() });
  const [search, setSearch] = useState('');
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const loadRunRef = useRef<AbortController | null>(null);
  const hashRunRef = useRef<string | null>(null);

  // --- library ---
  const loadLibrary = useCallback(async (refresh = false) => {
    setRefreshing(true);
    try {
      const lib = await api.library(refresh);
      setSessions(lib.sessions);
    } catch (e) {
      setLoadError(`Failed to load library: ${(e as Error).message}`);
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadLibrary();
  }, [loadLibrary]);

  const refreshLibrary = useCallback(() => void loadLibrary(true), [loadLibrary]);

  const loadRun = useCallback(async (runId: string) => {
    loadRunRef.current?.abort();
    const request = new AbortController();
    loadRunRef.current = request;
    setSelectedId(runId);
    // Keep URL hash synced so reloads and "Open in Browser" restore this run.
    hashRunRef.current = runId;
    const nextHash = `#run=${encodeURIComponent(runId)}`;
    if (typeof window !== 'undefined' && window.location.hash !== nextHash) {
      try {
        window.history.replaceState(null, '', nextHash);
      } catch {
        /* ignore restricted history environments */
      }
    }
    setLoading(true);
    setLoadError(null);
    setLiveSource(null);
    setSnapshot(null);
    setSelectedEventId(null);
    setInspectorOpen(false);
    setFilesOpen(false);
    setFilters({ active: new Set() });
    setSearch('');
    try {
      const initial = await api.snapshot(runId, request.signal);
      if (request.signal.aborted) return;
      setSnapshot(initial);
      if (initial.run.live) setLiveSource({ id: runId, revision: initial.revision });
    } catch (e) {
      if (request.signal.aborted) return;
      setLoadError((e as Error).message);
    } finally {
      if (!request.signal.aborted) setLoading(false);
    }
  }, []);

  // Deep-link support: #run=<id> opens that run directly (bookmarks, tests).
  useEffect(() => {
    const applyHash = () => {
      const m = /#run=([^&]+)/.exec(window.location.hash);
      if (!m) return;
      const id = decodeURIComponent(m[1]);
      if (hashRunRef.current !== id) {
        hashRunRef.current = id;
        void loadRun(id);
      }
    };
    applyHash();
    window.addEventListener('hashchange', applyHash);
    return () => {
      window.removeEventListener('hashchange', applyHash);
      loadRunRef.current?.abort();
      hashRunRef.current = null;
    };
  }, [loadRun]);

  // Only a new session starts a subscription. A reset replaces the whole
  // snapshot synchronously, without losing filters or racing another fetch.
  useEffect(() => {
    if (!liveSource) return;
    return openStream(
      liveSource.id,
      liveSource.revision,
      (batches) => setSnapshot((prev) => prev && mergeBatches(prev, batches)),
      (fresh) => {
        setSnapshot(fresh);
        setSelectedEventId((id) => fresh.events.some((e) => e.id === id) ? id : null);
      },
    );
  }, [liveSource]);

  const selectFirstHit = useCallback((id: string) => {
    setSelectedEventId(id);
    setAutoScrollSeq((n) => n + 1);
  }, []);
  const { matches, matchIndex, setMatchIndex, searching, searchTruncated } = useTraceSearch(
    selectedId, snapshot?.revision, events.at(-1)?.seq ?? -1, search.trim(), selectFirstHit,
  );
  const matchEventIds = useMemo(() => new Set(matches.map((m) => m.eventId)), [matches]);
  const activeMatch = matchIndex >= 0 && matchIndex < matches.length ? matches[matchIndex] : null;

  // --- filtering ---
  const filteredEvents = useMemo(() => {
    if (filters.active.size === 0) return events;
    const active = filters.active;
    return events.filter((e) => {
      switch (e.kind) {
        case 'tool_call':
        case 'tool_result':
          if (active.has('tools')) return true;
          if (e.kind === 'tool_call' && e.toolCategory !== 'other' && active.has(e.toolCategory)) return true;
          if (e.kind === 'tool_call' && (e.toolCategory === 'edit' || e.toolCategory === 'write') && active.has('edit')) return true;
          if (e.kind === 'tool_call' && (e.toolCategory === 'grep' || e.toolCategory === 'glob') && active.has('grep')) return true;
          if (e.kind === 'tool_result' && e.isError && active.has('errors')) return true;
          return false;
        case 'user_message':
          return active.has('user');
        case 'assistant_message':
          return active.has('assistant');
        case 'reasoning':
          return active.has('reasoning');
        case 'synthetic_message':
          return active.has('synthetic');
        case 'error':
          return active.has('errors');
        case 'compaction':
          return active.has('compaction');
        case 'turn_boundary':
          return active.has('requests');
        case 'system':
        case 'unknown':
          return active.has('system');
        case 'file_change':
          return active.has('edit') || active.has('tools');
        default:
          return true;
      }
    });
  }, [events, filters]);

  // Keep tool_result rows resolvable for calls that pass the filter.
  const patchedEvents = useMemo(() => {
    if (filters.active.size === 0) return filteredEvents;
    const active = filters.active;
    const hasToolFilter =
      active.has('tools') || active.has('bash') || active.has('read') || active.has('edit') || active.has('grep') || active.has('mcp');
    if (!hasToolFilter) return filteredEvents;
    const callIdOk = new Set<string>();
    for (const e of filteredEvents) if (e.kind === 'tool_call') callIdOk.add(e.callId);
    const includedSeq = new Set(filteredEvents.map((e) => e.seq));
    const extra = events.filter(
      (e) => e.kind === 'tool_result' && callIdOk.has(e.callId) && !includedSeq.has(e.seq),
    );
    return [...filteredEvents, ...extra].sort((a, b) => a.seq - b.seq);
  }, [filteredEvents, events, filters]);

  const visibleEventIds = useMemo(
    () => filters.active.size ? new Set(patchedEvents.map((e) => e.id)) : null,
    [filters.active.size, patchedEvents],
  );
  const hiddenMatchCount = useMemo(() => {
    if (!visibleEventIds || matches.length === 0) return 0;
    let n = 0;
    for (const m of matches) {
      if (!visibleEventIds.has(m.eventId)) n++;
    }
    return n;
  }, [matches, visibleEventIds]);

  // Stepping to a match scrolls the trajectory to its row; if active filters
  // hide that event, clear the filters so the jump lands on a visible row.
  const jumpToMatch = useCallback(
    (m: SearchMatch, openRawIfTruncated = false) => {
      if (visibleEventIds && !visibleEventIds.has(m.eventId)) {
        setFilters({ active: new Set() });
      }
      setSelectedEventId(m.eventId);
      if (openRawIfTruncated && m.matchedInRaw) setInspectorOpen(true);
      setAutoScrollSeq((n) => n + 1);
    },
    [visibleEventIds],
  );

  const stepMatch = useCallback(
    (delta: number) => {
      if (matches.length === 0) return;
      setMatchIndex((i) => {
        const next = (i + delta + matches.length) % matches.length;
        jumpToMatch(matches[next]);
        return next;
      });
    },
    [matches, jumpToMatch],
  );

  const selectMatch = useCallback(
    (index: number) => {
      if (index < 0 || index >= matches.length) return;
      setMatchIndex(index);
      jumpToMatch(matches[index], true);
    },
    [matches, jumpToMatch],
  );

  const selectedEvent = useMemo(
    () => selectedEventId ? events.find((e) => e.id === selectedEventId) ?? null : null,
    [events, selectedEventId],
  );

  const onSelectEvent = useCallback((eventId: string) => {
    setSelectedEventId(eventId);
    setInspectorOpen(true);
    setAutoScrollSeq((n) => n + 1);
  }, []);

  const onToggleFilter = useCallback((id: string) => {
    setFilters((prev) => {
      const next = new Set(prev.active);
      if (id === '__all') return { active: new Set() };
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return { active: next };
    });
  }, []);

  const onImport = useCallback(
    async (path: string) => {
      try {
        await api.importPath(path);
        await loadLibrary(true);
      } catch (e) {
        setLoadError(`Import failed: ${(e as Error).message}`);
      }
    },
    [loadLibrary],
  );

  const emptyState = (
    <div className="empty-state">
      <div className="empty-logo">
        <IconTraceMark />
      </div>
      <h2>Agent Run Inspector</h2>
      <p>
        Select a session from the library, or import a trace by path.
        <br />
        Claude Code sessions come from <span className="mono">~/.claude/projects</span>, Codex from{' '}
        <span className="mono">~/.codex/sessions</span>,
        <br />
        OpenCode from <span className="mono">~/.local/share/opencode/storage</span>, pi from{' '}
        <span className="mono">~/.pi/agent/sessions</span>.
      </p>
      {sessions.length === 0 && !refreshing && (
        <p className="empty-hint">
          No sessions discovered yet. Make sure the directories exist, or import a <span className="mono">.jsonl</span> trace
          manually with the <span className="mono">+</span> button.
        </p>
      )}
    </div>
  );

  return (
    <div className="app">
      <SessionLibrary
        sessions={sessions}
        selectedId={selectedId}
        onSelect={loadRun}
        onRefresh={refreshLibrary}
        refreshing={refreshing}
        onImport={onImport}
      />
      <main className="main">
        {loadError && (
          <div className="error-banner">
            {loadError}
            <button onClick={() => setLoadError(null)} title="Dismiss" aria-label="Dismiss error">
              <IconClose size={13} />
            </button>
          </div>
        )}
        {loading && (
          <div className="loading-state">
            <div className="loading-spinner" />
            <div>Parsing trace{selectedId ? ` ${selectedId.split(':')[1] ?? ''}` : ''}…</div>
            <div className="loading-hint">Large files (100MB+) can take a few seconds.</div>
          </div>
        )}
        {!loading && !run && emptyState}
        {!loading && run && (
          <>
            <RunHeader
              run={run}
              fileChanges={fileChanges}
              onShowFiles={() => setFilesOpen(!filesOpen)}
              filesOpen={filesOpen}
            />
            <Timeline spans={spans} onSelect={onSelectEvent} matchEventIds={matchEventIds} activeMatchId={activeMatch?.eventId ?? null} />
            <FilterBar
              filters={filters}
              onToggle={onToggleFilter}
              search={search}
              onSearch={setSearch}
              matches={matches}
              matchIndex={matchIndex}
              onStepMatch={stepMatch}
              onSelectMatch={selectMatch}
              searching={searching}
              searchTruncated={searchTruncated}
              hiddenMatchCount={hiddenMatchCount}
              total={events.length}
              shown={patchedEvents.length}
            />
            <Trajectory
              runId={run.id}
              events={patchedEvents}
              selectedEventId={selectedEventId}
              onSelect={onSelectEvent}
              autoScrollSeq={autoScrollSeq}
              live={run.live}
              searchQuery={search.trim()}
              matchEventIds={matchEventIds}
              activeMatchId={activeMatch?.eventId ?? null}
            />
          </>
        )}
      </main>
      {(inspectorOpen || filesOpen) && (
        <aside className="right-panel">
          {filesOpen && <FilesPanel fileChanges={fileChanges} onJump={onSelectEvent} />}
          {inspectorOpen && (
            <Inspector run={run!} event={selectedEvent} onClose={() => setInspectorOpen(false)} />
          )}
        </aside>
      )}
      <footer className="statusbar">
        <span>{sessions.length} sessions</span>
        {run && (
          <>
            <span>{run.fileName}</span>
            <span className="mono">{fmtBytes(run.fileSizeBytes)}</span>
            <span>{run.stats.requests} requests</span>
            <span>{run.stats.events} events</span>
            {run.live && (
              <span className="status-live">
                <span className="live-badge">LIVE</span>
              </span>
            )}
          </>
        )}
        <span className="status-right">
          <span className="status-privacy" title="Traces are read locally; nothing leaves this machine">
            <IconLock size={11} />
            local only · no telemetry
          </span>
          {shellMode && (
            <button
              className="browser-btn"
              title="Open the current view in your default browser"
              onClick={() => {
                void api.openInBrowser(window.location.href).catch(() => undefined);
              }}
            >
              <IconExternal size={11} />
              Browser
            </button>
          )}
          <button
            className="quit-btn"
            title="Stop the local trace-review server"
            onClick={() => {
              void api.quit().catch(() => undefined);
            }}
          >
            <IconPower size={11} />
            Quit
          </button>
        </span>
      </footer>
    </div>
  );
}
