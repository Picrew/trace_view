import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { saveReading } from './readingStore.js';
import type { RunSnapshot } from './api.js';
import { bookmark, filterEvents, isFailure, successfulRepeats, type Jump, type Reading } from './navigation.js';
import { TraceSource } from './components/TraceSource.js';
import { useTraceSearch } from './useTraceSearch.js';
import { RunHeader } from './components/RunHeader.js';
import { RunNavigator } from './components/RunNavigator.js';
import { Timeline } from './components/Timeline.js';
import { FilterBar } from './components/FilterBar.js';
import { Trajectory } from './components/Trajectory.js';
import { Inspector } from './components/Inspector.js';
import { FilesPanel } from './components/FilesPanel.js';

export function RunView({ snapshot, reading, reload, children }: {
  snapshot: RunSnapshot;
  reading: Reading;
  reload: () => void;
  children: ReactNode;
}): JSX.Element {
  const { run, events, spans, fileChanges, revision } = snapshot;
  const source = useMemo(() => ({ generation: snapshot.generation, reload }), [snapshot.generation, reload]);
  const [filters, setFilters] = useState(reading.filters);
  const [search, setSearch] = useState(reading.search);
  const [selected, setSelected] = useState(reading.selected);
  const [inspectorOpen, setInspectorOpen] = useState(reading.inspectorOpen);
  const [filesOpen, setFilesOpen] = useState(reading.filesOpen);
  const [timelineCollapsed, setTimelineCollapsed] = useState(reading.timelineCollapsed ?? false);
  const [back, setBack] = useState(reading.back);
  const [jump, setJump] = useState<Jump>(() => ({ restore: bookmark(reading) }));
  const searchOrigin = useRef<ReturnType<typeof bookmark>>();
  const inspectTrigger = useRef<HTMLElement | null>(null);
  const visible = useMemo(() => filterEvents(events, filters), [events, filters]);
  const visibleIds = useMemo(() => filters.size ? new Set(visible.map(e => e.id)) : null, [filters, visible]);
  const selectedEvent = useMemo(() => selected ? events.find(e => e.id === selected) : undefined, [events, selected]);

  const repeats = useMemo(() => run.stats.errors ? successfulRepeats(events) : null, [events, run.stats.errors]);
  const navigate = useCallback((id: string, context = false) => {
    if (context || (visibleIds && !visibleIds.has(id))) {
      const origin = bookmark(reading);
      setBack(prev => prev ?? origin);
      if (filters.size) setFilters(new Set());
    }
    setSelected(id);
    setJump({ id });
  }, [visibleIds, filters, reading]);

  const { matches, matchIndex, setMatchIndex, searching, searchError, retrySearch, hiddenMatchCount } = useTraceSearch(
    run.id, revision, snapshot.generation, events.at(-1)?.seq ?? -1, search.trim(), visibleIds, navigate, reading.matchId,
  );
  const activeMatch = matches[matchIndex];
  const matchEventIds = useMemo(() => new Set(matches.map(m => m.eventId)), [matches]);
  useLayoutEffect(() => {
    Object.assign(reading, { filters, search, selected, inspectorOpen, filesOpen, timelineCollapsed, back, matchId: activeMatch?.eventId });
  }, [reading, filters, search, selected, inspectorOpen, filesOpen, timelineCollapsed, back, activeMatch]);

  const mainRef = useRef<HTMLElement>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const persist = () => saveReading(run.id, snapshot.generation, reading);
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(persist, 350);
    };
    const el = mainRef.current;
    el?.addEventListener('scroll', schedule, true);
    window.addEventListener('pagehide', persist);
    document.addEventListener('visibilitychange', persist);
    schedule();
    return () => {
      clearTimeout(timer);
      el?.removeEventListener('scroll', schedule, true);
      window.removeEventListener('pagehide', persist);
      document.removeEventListener('visibilitychange', persist);
      persist();
    };
  }, [reading, run.id, snapshot.generation]);

  const errorActions = useCallback((id: string) => {
    const success = repeats?.get(id);
    return (
      <>
        {filters.size > 0 && <button className="tool-context" onClick={() => navigate(id, true)}>View context</button>}
        {success && (
          <button className="tool-context" title="Same arguments, later exit code 0" onClick={() => navigate(success, true)}>
            Next successful run
          </button>
        )}
      </>
    );
  }, [repeats, filters, navigate]);

  const selectMatch = (index: number) => {
    setMatchIndex(index);
    navigate(matches[index].eventId);
  };
  const inspect = useCallback((id: string, trigger?: HTMLElement) => {
    inspectTrigger.current = trigger ?? null;
    setSelected(id);
    setInspectorOpen(true);
  }, []);
  const closeInspector = () => {
    setInspectorOpen(false);
    inspectTrigger.current?.focus({ preventScroll: true });
    inspectTrigger.current = null;
  };
  const nextError = () => {
    const errors = events.filter(isFailure);
    const next = errors[errors.findIndex(e => e.id === selected) + 1] ?? errors[0];
    if (next) navigate(next.id);
  };
  const toggleFilter = (id: string) => {
    searchOrigin.current = undefined;
    setBack(undefined);
    const next = new Set(filters);
    if (id === '__all') next.clear();
    else if (!next.delete(id)) next.add(id);
    setFilters(next);
  };
  const changeQuery = (value: string) => {
    if (!search.trim() && value.trim()) searchOrigin.current = bookmark(reading);
    if (!value.trim() && searchOrigin.current) {
      const origin = searchOrigin.current;
      setFilters(origin.filters);
      setBack(previous => previous === origin ? undefined : previous);
      setSelected(origin.selected);
      setJump({ restore: origin });
      searchOrigin.current = undefined;
    }
    setSearch(value);
  };
  const restore = () => {
    if (!back) return;
    setFilters(back.filters);
    setSelected(back.selected);
    setJump({ restore: back });
    setBack(undefined);
  };

  return (
    <TraceSource.Provider value={source}>
      <main ref={mainRef} className="main">
        {children}
        <RunHeader run={run} fileChanges={fileChanges} onNextError={nextError}
          onShowFiles={() => setFilesOpen(!filesOpen)} filesOpen={filesOpen} />
        <Timeline spans={spans} onSelect={navigate} matchEventIds={matchEventIds}
          activeMatchId={activeMatch?.eventId ?? null} collapsed={timelineCollapsed}
          onToggle={() => setTimelineCollapsed(value => !value)}>
          <RunNavigator events={events} onJump={navigate} />
        </Timeline>
        <FilterBar
          filters={filters}
          onToggle={toggleFilter}
          onRestore={back && restore}
          restoreLabel={back?.filters.size ? 'Restore filters' : 'Back'}
          search={search}
          onSearch={changeQuery}
          onSearchAll={() => {
            const origin = searchOrigin.current ?? bookmark(reading);
            searchOrigin.current = origin;
            setBack(origin);
            setFilters(new Set());
          }}
          matches={matches}
          matchIndex={matchIndex}
          onStepMatch={delta => {
            if (matches.length) selectMatch((matchIndex + delta + matches.length) % matches.length);
          }}
          onSelectMatch={selectMatch}
          searching={searching}
          searchError={searchError}
          retrySearch={retrySearch}
          hiddenMatchCount={hiddenMatchCount}
          total={events.length}
          shown={visible.length}
        />
        <Trajectory
          runId={run.id}
          events={visible}
          selectedEventId={selectedEvent?.id ?? null}
          onSelect={inspect}
          errorActions={errorActions}
          jump={jump}
          reading={reading}
          live={run.live}
          searchQuery={search.trim()}
          matchEventIds={matchEventIds}
          activeMatch={activeMatch}
        />
      </main>
      {(filesOpen || (inspectorOpen && selectedEvent)) && (
        <aside className="right-panel">
          {filesOpen && <FilesPanel fileChanges={fileChanges} onJump={navigate} selected={selected} onClose={() => setFilesOpen(false)} />}
          {inspectorOpen && selectedEvent && (
            <Inspector run={run} event={selectedEvent} onClose={closeInspector} />
          )}
        </aside>
      )}
    </TraceSource.Provider>
  );
}
