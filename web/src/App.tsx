import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { SessionSummary } from './types.js';
import { api, mergeBatches, openStream, type RunSnapshot } from './api.js';
import { Home } from './components/Home.js';
import { forgetReading, readIds, readSetting, restoreReading, writeSetting } from './readingStore.js';
import { SessionLibrary, type LibraryActions } from './components/SessionLibrary.js';
import { RunView } from './RunView.js';
import { extendsTrajectory, openReading, type Reading } from './navigation.js';
import { fmtBytes } from './format.js';
import { IconClose, IconExternal, IconLock, IconPower } from './components/Icons.js';

export function App(): JSX.Element {
  const library = useRef<LibraryActions>(null);
  const [recent, setRecent] = useState(() => readIds('recent'));
  const [favorites, setFavorites] = useState(() => readIds('favorites'));
  const [width, setWidth] = useState(() => Number(readSetting('width', 326)) || 326);
  const resize = useCallback((value: number) => setWidth(Math.max(288, Math.min(520, value))), []);
  useEffect(() => { writeSetting('width', width); }, [width]);
  useEffect(() => { writeSetting('favorites', favorites); }, [favorites]);
  const previousRecent = useRef(recent);
  useEffect(() => {
    for (const id of previousRecent.current) if (!recent.includes(id)) forgetReading(id);
    previousRecent.current = recent;
    writeSetting('recent', recent);
  }, [recent]);
  const toggleFavorite = useCallback((id: string) => {
    setFavorites(ids => ids.includes(id) ? ids.filter(item => item !== id) : [id, ...ids]);
  }, []);
  const [showLibrary, setShowLibrary] = useState(false);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Set by the native macOS shell (injected user script) — enables the
  // "open this view in the browser" entry that the shell provides.
  const [shellMode] = useState(() => (window as any).__TRACE_REVIEW_APP__ === true);
  const [snapshot, setSnapshot] = useState<RunSnapshot | null>(null);
  const [liveSource, setLiveSource] = useState<{ id: string; revision: string } | null>(null);
  const run = snapshot?.run;
  const displayed = useRef(snapshot);
  useLayoutEffect(() => { displayed.current = snapshot; }, [snapshot]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const history = useRef(new Map<string, Reading>());
  const [reading, setReading] = useState<Reading | null>(null);
  const loadRunRef = useRef<AbortController | null>(null);
  const hashRunRef = useRef<string | null>(null);

  // --- library ---
  const lastLibraryRequest = useRef(0);
  const loadLibrary = useCallback(async (refresh = false) => {
    const request = ++lastLibraryRequest.current;
    setRefreshing(true);
    try {
      const lib = await api.library(refresh);
      if (request !== lastLibraryRequest.current) return;
      setSessions(lib.sessions);
      setLoadError(error => error?.startsWith('Failed to load library') ? null : error);
      return true;
    } catch (e) {
      if (request === lastLibraryRequest.current) setLoadError(`Failed to load library: ${(e as Error).message}`);
    } finally {
      if (request === lastLibraryRequest.current) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadLibrary();
  }, [loadLibrary]);

  useEffect(() => {
    if (selectedId) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void loadLibrary();
    }, 60_000);
    return () => clearInterval(timer);
  }, [selectedId, loadLibrary]);

  const goHome = useCallback(() => {
    loadRunRef.current?.abort();
    hashRunRef.current = null;
    setLiveSource(null);
    setSelectedId(null);
    setSnapshot(null);
    setReading(null);
    setLoading(false);
    setShowLibrary(false);
    setLoadError(null);
    if (window.location.hash) window.history.pushState(null, '', window.location.pathname + window.location.search);
    void loadLibrary();
  }, [loadLibrary]);

  const loadRun = useCallback(async (runId: string) => {
    loadRunRef.current?.abort();
    const previous = displayed.current?.run.id === runId ? displayed.current : null;
    const request = new AbortController();
    loadRunRef.current = request;
    setShowLibrary(false);
    setSelectedId(runId);
    // Keep URL hash synced so reloads and "Open in Browser" restore this run.
    hashRunRef.current = runId;
    const nextHash = `#run=${encodeURIComponent(runId)}`;
    if (typeof window !== 'undefined' && window.location.hash !== nextHash) {
      try {
        window.history.pushState(null, '', nextHash);
      } catch {
        /* ignore restricted history environments */
      }
    }
    setLoading(true);
    setLoadError(null);
    setLiveSource(null);
    setSnapshot(null);
    try {
      const initial = await api.snapshot(runId, request.signal);
      if (request.signal.aborted) return;
      const reading = openReading(history.current, runId, initial.run.live);
      if (previous && previous.generation !== initial.generation && extendsTrajectory(previous.events, initial.events)) {
        reading.generation = initial.generation;
      }
      restoreReading(runId, initial.generation, reading);
      setReading(reading);
      setRecent(ids => [runId, ...ids.filter(id => id !== runId)].slice(0, 20));
      setSnapshot(initial);
      if (initial.run.live) setLiveSource({ id: runId, revision: initial.revision });
    } catch (e) {
      if (request.signal.aborted) return;
      setLoadError((e as Error).message);
    } finally {
      if (!request.signal.aborted) setLoading(false);
    }
  }, []);

  const refreshLibrary = useCallback(async () => {
    const id = hashRunRef.current;
    const refreshed = await loadLibrary(true);
    if (refreshed && id && id === hashRunRef.current) void loadRun(id);
  }, [loadLibrary, loadRun]);

  // Deep-link support: #run=<id> opens that run directly (bookmarks, tests).
  useEffect(() => {
    const applyHash = () => {
      const m = /#run=([^&]+)/.exec(window.location.hash);
      if (!m) {
        if (hashRunRef.current) goHome();
        return;
      }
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
  }, [loadRun, goHome]);

  // Only a new session starts a subscription. A reset replaces the whole
  // snapshot synchronously, without losing filters or racing another fetch.
  useEffect(() => {
    if (!liveSource) return;
    return openStream(
      liveSource.id,
      liveSource.revision,
      (batches) => setSnapshot(prev => prev?.run.id === liveSource.id ? mergeBatches(prev, batches) : prev),
      next => {
        if (hashRunRef.current !== liveSource.id) return;
        const current = history.current.get(liveSource.id);
        if (current) restoreReading(liveSource.id, next.generation, current);
        setSnapshot(next);
      },
    );
  }, [liveSource]);

  useEffect(() => {
    if (!run || run.harbor) return;
    setSessions(prev => {
      const i = prev.findIndex(s => s.id === run.id);
      if (i < 0) return prev;
      const row = prev[i];
      if (row.mtimeMs === run.mtimeMs && row.live === run.live && row.fileSizeBytes === run.fileSizeBytes) return prev;
      const next = prev.slice();
      next[i] = { ...row, live: run.live, endedAt: run.endedAt, fileSizeBytes: run.fileSizeBytes, mtimeMs: run.mtimeMs };
      return next.sort((a, b) => b.mtimeMs - a.mtimeMs);
    });
  }, [run]);

  const banner = loadError && (
    <div className="error-banner">
      {loadError}
      <button onClick={() => setLoadError(null)} title="Dismiss" aria-label="Dismiss error">
        <IconClose size={13} />
      </button>
    </div>
  );

  const openImport = useCallback((id?: string) => {
    void loadLibrary();
    if (id) void loadRun(id);
  }, [loadLibrary, loadRun]);

  const removeHarbor = useCallback((ids: string[]) => {
    const removed = new Set(ids);
    setSessions(prev => prev.filter(session => !removed.has(session.id)));
    setRecent(prev => prev.filter(id => !removed.has(id)));
    setFavorites(prev => prev.filter(id => !removed.has(id)));
    for (const id of ids) {
      history.current.delete(id);
      forgetReading(id);
    }
    if (selectedId && removed.has(selectedId)) {
      loadRunRef.current?.abort();
      hashRunRef.current = null;
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
      setLiveSource(null);
      setSelectedId(null);
      setSnapshot(null);
      setReading(null);
      setLoading(false);
      setLoadError(null);
    }
  }, [selectedId]);

  return (
    <div className={showLibrary ? 'app show-library' : 'app'}
      style={{ '--library-width': width + 'px' } as React.CSSProperties}>
      {showLibrary && <button className="library-shade" aria-label="Dismiss library" onClick={() => setShowLibrary(false)} />}
      <SessionLibrary
        ref={library}
        recent={recent}
        favorites={favorites}
        onFavorite={toggleFavorite}
        onHome={goHome}
        width={width}
        onResize={resize}
        sessions={sessions}
        selectedId={selectedId}
        onSelect={loadRun}
        onRefresh={refreshLibrary}
        refreshing={refreshing}
        failed={loadError?.startsWith('Failed to load library')}
        onImported={openImport}
        onRemoved={removeHarbor}
      />
      {snapshot && reading ? (
        <RunView key={snapshot.run.id + snapshot.generation} snapshot={snapshot} reading={reading} reload={refreshLibrary}>{banner}</RunView>
      ) : (
        <main className="main">
          {banner}
          {loading ? (
            <div className="loading-state">
              <div className="loading-spinner" />
              <div>Parsing trace{selectedId ? ` ${selectedId.split(':')[1] ?? ''}` : ''}…</div>
              <div className="loading-hint">Large files (100MB+) can take a few seconds.</div>
            </div>
          ) : (
            <Home sessions={sessions} recent={recent} favorites={favorites}
              refreshing={refreshing} failed={!!loadError} onSelect={id => { library.current?.reveal(id); void loadRun(id); }}
              onLocal={() => library.current?.openLocal()} onHarbor={() => library.current?.openHarbor()} />
          )}
        </main>
      )}
      <footer className="statusbar">
        <button className="library-toggle" aria-expanded={showLibrary} onClick={() => setShowLibrary(!showLibrary)}>
          Sessions ({sessions.length})
        </button>
        <span className="session-count">{sessions.length} sessions</span>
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
