import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { SessionSummary } from '../types.js';
import { PROVIDER_LABEL, dateGroup, fmtBytes, fmtDuration, fmtTokens, relativeTime } from '../format.js';
import { HarborImport, HarborSelection } from './HarborImport.js';
import { LocalImport } from './LocalImport.js';
import { IconPlus, IconRefresh, IconSearch } from './Icons.js';

const PROVIDER_ORDER: string[] = ['claude-code', 'codex', 'opencode', 'pi', 'generic', 'agy'];
const PROVIDER_ABBR: Record<string, string> = {
  'claude-code': 'CC',
  codex: 'CX',
  opencode: 'OC',
  pi: 'PI',
  agy: 'AG',
  harbor: 'HB',
  generic: 'GX',
};

// One fixed three-line row, plus a sticky heading at each date boundary.
const ROW_HEIGHT = 74;
const HEADER_HEIGHT = 35;

export const SessionLibrary = memo(function SessionLibrary({
  sessions,
  selectedId,
  onSelect,
  onRefresh,
  refreshing,
  onImported,
  onRemoved,
}: {
  sessions: SessionSummary[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onRefresh: () => void;
  refreshing: boolean;
  onImported: (id?: string) => void;
  onRemoved: (ids: string[]) => void;
}): JSX.Element {
  const [filter, setFilter] = useState('');
  const [providerFilter, setProviderFilter] = useState<Set<string>>(new Set());
  const [importOpen, setImportOpen] = useState(false);
  const [importing, setImporting] = useState(false);
  const importToggle = useRef<HTMLButtonElement>(null);
  const pendingImport = useRef<string>();

  const filtered = useMemo(() => {
    const q = filter.toLowerCase();
    return sessions.filter((s) => {
      if (providerFilter.size > 0 && !providerFilter.has(s.provider)) return false;
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q) ||
        s.project.toLowerCase().includes(q) ||
        s.fileName.toLowerCase().includes(q) ||
        (s.gitBranch ?? '').toLowerCase().includes(q) ||
        (s.harbor && [s.harbor.sessionId, s.harbor.trajectoryId, s.harbor.agent, ...s.models]
          .some(value => value?.toLowerCase().includes(q)))
      );
    });
  }, [sessions, filter, providerFilter]);

  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const s of sessions) c[s.provider] = (c[s.provider] ?? 0) + 1;
    return c;
  }, [sessions]);

  // Harbor has a permanent import action, even before its first rollout.
  const chipProviders = useMemo(() => {
    const present = Object.keys(counts);
    return [
      ...PROVIDER_ORDER.filter((p) => counts[p]),
      ...present.filter((p) => p !== 'harbor' && !PROVIDER_ORDER.includes(p)).sort(),
    ];
  }, [counts]);

  const { groups, starts } = useMemo(() => {
    const groups: Array<{ label: string; start: number; count: number }> = [];
    const starts = new Set<number>();
    filtered.forEach((session, index) => {
      const label = dateGroup(session.mtimeMs);
      const last = groups.at(-1);
      if (last?.label === label) last.count++;
      else {
        starts.add(index);
        groups.push({ label, start: index, count: 1 });
      }
    });
    return { groups, starts };
  }, [filtered]);

  const listRef = useRef<HTMLDivElement>(null);
  const list = useVirtualizer({
    count: filtered.length,
    getScrollElement: () => listRef.current,
    getItemKey: useCallback((i: number) => filtered[i].id, [filtered]),
    estimateSize: (i) => ROW_HEIGHT + (starts.has(i) ? HEADER_HEIGHT : 0),
    initialRect: { width: 300, height: 720 },
    overscan: 8,
  });
  const visible = list.getVirtualItems();
  const first = visible[0]?.index ?? 0;
  const end = (visible.at(-1)?.index ?? -1) + 1;
  useLayoutEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [filter, providerFilter]);

  // The run may open before the refreshed library includes its row.
  useLayoutEffect(() => {
    if (!selectedId || pendingImport.current !== selectedId) return;
    const index = filtered.findIndex(s => s.id === selectedId);
    if (index < 0) return;
    list.scrollToIndex(index, { align: 'auto' });
    pendingImport.current = undefined;
  }, [selectedId, filtered, list]);

  const finishImport = (id?: string, provider?: string) => {
    pendingImport.current = id;
    setImportOpen(false);
    setFilter('');
    setProviderFilter(new Set(provider ? [provider] : []));
    onImported(id);
  };

  const toggleProvider = (p: string) => {
    setProviderFilter((prev) => {
      const next = new Set(prev);
      if (next.has(p)) next.delete(p);
      else next.add(p);
      return next;
    });
  };

  const providerChip = (p: string) => (
    <button
      key={p}
      className={`provider-chip provider-${p} ${providerFilter.size === 0 || providerFilter.has(p) ? 'on' : 'off'}`}
      onClick={() => toggleProvider(p)}
      aria-pressed={providerFilter.has(p)}
    >
      <span className="provider-dot" />
      {PROVIDER_LABEL[p] ?? p}
      <span className="chip-count">{counts[p]}</span>
    </button>
  );

  return (
    <div className="library">
      <div className="library-header">
        <div className="library-title">
          <span className="app-name">Trace Review</span>
          <span className="session-count">{sessions.length} sessions</span>
        </div>
        <div className="library-actions">
          <button
            className="icon-btn"
            title="Rescan session directories"
            aria-label="Rescan session directories"
            onClick={onRefresh}
            disabled={refreshing}
          >
            <IconRefresh />
          </button>
          <button
            className={`icon-btn ${importOpen ? 'on' : ''}`}
            ref={importToggle}
            title="Import traces from a file or folder"
            disabled={importing}
            aria-label="Import traces from a file or folder"
            aria-expanded={importOpen}
            onClick={() => setImportOpen(!importOpen)}
          >
            <IconPlus />
          </button>
        </div>
      </div>

      {importOpen && (
        <LocalImport
          busy={importing}
          onBusy={setImporting}
          onComplete={finishImport}
          onCancel={() => {
            setImportOpen(false);
            importToggle.current?.focus();
          }}
        />
      )}

      <div className="library-search">
        <IconSearch size={14} className="field-icon" />
        <input aria-label="Search sessions" placeholder="Title, project, file or branch…" value={filter} onChange={(e) => setFilter(e.target.value)} />
      </div>

      <div className={`provider-chips ${providerFilter.size > 0 ? 'filtering' : ''}`}>
        {chipProviders.map(providerChip)}
        <HarborImport
          busy={importing}
          onBusy={setImporting}
          onComplete={id => finishImport(id, 'harbor')}
        >
          {counts.harbor ? providerChip('harbor') : null}
        </HarborImport>
      </div>

      {!importing && providerFilter.size === 1 && providerFilter.has('harbor') && filtered.length > 0 && (
        <HarborSelection key={filter} sessions={filtered} selectedId={selectedId} onRemoved={ids => {
          onRemoved(ids);
          if (ids.length === counts.harbor) setProviderFilter(new Set());
          setFilter('');
          setImportOpen(false);
        }} />
      )}
      <div className="library-list" ref={listRef}>
        {groups.length === 0 && <div className="library-empty">No sessions match.
          {filter && <p>Search covers titles, projects, filenames and branches. Open a session and press ⌘F to search its contents.</p>}
        </div>}
        {groups.map(({ label, start, count }) => {
          const from = Math.max(first, start);
          const to = Math.min(end, start + count);
          // Keep native sticky headers and the exact scroll extent. Only
          // visible sessions (plus overscan) need DOM nodes and animations.
          return (
            <div key={label} className="library-group" style={{ height: HEADER_HEIGHT + count * ROW_HEIGHT }}>
              <div className="group-label" style={{ height: HEADER_HEIGHT }}>{label}</div>
              {from < to && (
                <div style={{ paddingTop: (from - start) * ROW_HEIGHT }}>
                  {filtered.slice(from, to).map((s) => (
                    <SessionItem key={s.id} s={s} active={s.id === selectedId} onSelect={onSelect} />
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
});

const SessionItem = memo(function SessionItem({ s, active, onSelect }: {
  s: SessionSummary;
  active: boolean;
  onSelect: (id: string) => void;
}): JSX.Element {
  return (
    <button
      style={{ height: ROW_HEIGHT - 1 }}
      className={`session-item ${active ? 'active' : ''}`}
      aria-current={active ? 'true' : undefined}
      onClick={() => onSelect(s.id)}
    >
      <div className="session-title-line">
        {s.live && <span className="live-dot" title="Modified recently — possibly still running" />}
        <span className="session-title" title={s.title}>{s.title}</span>
        {s.harbor?.reward !== undefined && <span className="harbor-reward" title="Reward">R {s.harbor.reward}</span>}
      </div>
      <div className="session-meta">
        <span className="session-project" title={s.filePath}>
          {s.project}
          {s.gitBranch && <span className="session-branch">{` · ${s.gitBranch}`}</span>}
        </span>
      </div>
      <div className="session-stats">
        <span className={`session-provider provider-${s.provider}`} title={PROVIDER_LABEL[s.provider] ?? s.provider}>
          {PROVIDER_ABBR[s.provider] ?? s.provider.slice(0, 2).toUpperCase()}
        </span>
        {s.harbor ? <span>{s.harbor.steps} steps</span> : <span>{relativeTime(s.mtimeMs)}</span>}
        {s.endedAt && s.startedAt && <span>{fmtDuration(Date.parse(s.endedAt) - Date.parse(s.startedAt))}</span>}
        <span>{fmtBytes(s.fileSizeBytes)}</span>
        {s.usage && s.usage.totalTokens > 0 && <span>{fmtTokens(s.usage.totalTokens)} tok</span>}
        {s.stats && s.stats.toolCalls > 0 && <span>{s.stats.toolCalls} tools</span>}
        {s.models.length > 0 && (
          <span className="session-model" title={s.models.join(', ')}>
            {s.models[0]}
          </span>
        )}
      </div>
    </button>
  );
});
