import { useCallback, useEffect, useRef, useState } from 'react';
import type { SessionSummary } from './types.js';
import { api, mergeBatches, openStream, type RunSnapshot } from './api.js';
import { SessionLibrary } from './components/SessionLibrary.js';
import { RunView } from './RunView.js';
import { openReading, type Reading } from './navigation.js';
import { fmtBytes } from './format.js';
import { IconClose, IconExternal, IconLock, IconPower, IconTraceMark } from './components/Icons.js';

export function App(): JSX.Element {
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
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const history = useRef(new Map<string, Reading>());
  const [reading, setReading] = useState<Reading | null>(null);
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
    setShowLibrary(false);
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
    try {
      const initial = await api.snapshot(runId, request.signal);
      if (request.signal.aborted) return;
      setReading(openReading(history.current, runId));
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
      setSnapshot,
    );
  }, [liveSource]);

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

  const banner = loadError && (
    <div className="error-banner">
      {loadError}
      <button onClick={() => setLoadError(null)} title="Dismiss" aria-label="Dismiss error">
        <IconClose size={13} />
      </button>
    </div>
  );

  const openHarbor = useCallback((id: string) => {
    void loadLibrary();
    void loadRun(id);
  }, [loadLibrary, loadRun]);

  const removeHarbor = useCallback((ids: string[]) => {
    const removed = new Set(ids);
    setSessions(prev => prev.filter(session => !removed.has(session.id)));
    for (const id of ids) history.current.delete(id);
    if (selectedId && removed.has(selectedId)) {
      loadRunRef.current?.abort();
      hashRunRef.current = null;
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
      setSelectedId(null);
      setSnapshot(null);
      setReading(null);
      setLoading(false);
      setLoadError(null);
    }
  }, [selectedId]);

  const emptyState = (
    <div className="empty-state">
      <div className="empty-logo">
        <IconTraceMark />
      </div>
      <h2>Agent Run Inspector</h2>
      <p>
        Select a session or use <strong>+</strong> to import a trace by path or open Harbor rollouts.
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
    <div className={showLibrary ? 'app show-library' : 'app'}>
      {showLibrary && <button className="library-shade" aria-label="Dismiss library" onClick={() => setShowLibrary(false)} />}
      <SessionLibrary
        sessions={sessions}
        selectedId={selectedId}
        onSelect={loadRun}
        onRefresh={refreshLibrary}
        refreshing={refreshing}
        onImport={onImport}
        onHarbor={openHarbor}
        onRemoved={removeHarbor}
      />
      {snapshot && reading ? (
        <RunView key={snapshot.run.id} snapshot={snapshot} reading={reading}>{banner}</RunView>
      ) : (
        <main className="main">
          {banner}
          {loading ? (
            <div className="loading-state">
              <div className="loading-spinner" />
              <div>Parsing trace{selectedId ? ` ${selectedId.split(':')[1] ?? ''}` : ''}…</div>
              <div className="loading-hint">Large files (100MB+) can take a few seconds.</div>
            </div>
          ) : emptyState}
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
