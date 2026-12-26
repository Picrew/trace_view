import { forwardRef, memo, useCallback, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { SessionSummary } from '../types.js';
import { dateMatches, libraryRows, matchesSession, sessionsById, sessionLabels } from '../library.js';
import { PROVIDER_LABEL, fmtBytes, fmtDuration, fmtDateTime, relativeTime } from '../format.js';
import { HarborImport, HarborSelection } from './HarborImport.js';
import { LocalImport } from './LocalImport.js';
import { IconChevron, IconClose, IconFilters, IconHome, IconLocate, IconPlus, IconRefresh, IconSearch, IconStar } from './Icons.js';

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
const EMPTY: string[] = [];
const ROW_HEIGHT = 74;
const HEADER_HEIGHT = 35;

export interface LibraryActions {
  reveal(id: string): void;
  openLocal(): void;
  openHarbor(): void;
}
interface Props {
  sessions: SessionSummary[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onRefresh: () => void;
  refreshing: boolean;
  failed?: boolean;
  onImported: (id?: string) => void;
  onRemoved: (ids: string[]) => void;
  recent?: string[];
  favorites?: string[];
  onFavorite?: (id: string) => void;
  onHome?: () => void;
  width?: number;
  onResize?: (width: number) => void;
}

export const SessionLibrary = memo(forwardRef<LibraryActions, Props>(function SessionLibrary({
  sessions, selectedId, onSelect, onRefresh, refreshing, failed, onImported, onRemoved,
  recent = EMPTY, favorites = EMPTY, onFavorite, onHome, width = 326, onResize,
}, ref) {
  const [advanced, setAdvanced] = useState(false);
  const [project, setProject] = useState('');
  const [model, setModel] = useState('');
  const [range, setRange] = useState('');
  const [scope, setScope] = useState<'all' | 'recent' | 'favorites'>('all');
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [batch, setBatch] = useState<string[]>([]);
  const [showBatch, setShowBatch] = useState(false);
  const labelFor = useMemo(() => sessionLabels(sessions), [sessions]);
  const starred = useMemo(() => new Set(favorites), [favorites]);
  const projects = useMemo(() => [...new Set(sessions.map(s => s.project))].sort(), [sessions]);
  const models = useMemo(() => [...new Set(sessions.flatMap(s => s.models))].sort(), [sessions]);
  const openGuide = useRef<() => void>(null);
  const [filter, setFilter] = useState('');
  const [providerFilter, setProviderFilter] = useState<Set<string>>(new Set());
  const [importOpen, setImportOpen] = useState(false);
  const [importing, setImporting] = useState(false);
  const importToggle = useRef<HTMLButtonElement>(null);
  const pending = useRef<string>();
  const advancedCount = [project, model, range].filter(Boolean).length;
  const hasFilters = providerFilter.size > 0 || !!filter || advancedCount > 0 || scope !== 'all' || showBatch;
  useImperativeHandle(ref, () => ({
    reveal: id => { pending.current = id; reset(); },
    openLocal: () => { if (!importing) setImportOpen(true); },
    openHarbor: () => openGuide.current?.(),
  }), [importing]);

  const filtered = useMemo(() => {
    const now = Date.now();
    const source = scope === 'recent' ? sessionsById(sessions, recent) : sessions;
    const batchIds = showBatch ? new Set(batch) : null;
    return source.filter(s =>
      (!batchIds || batchIds.has(s.id)) &&
      (scope !== 'favorites' || starred.has(s.id)) &&
      (!providerFilter.size || providerFilter.has(s.provider)) &&
      (!project || s.project === project) &&
      (!model || s.models.includes(model)) &&
      dateMatches(s.mtimeMs, range, now) && matchesSession(s, filter));
  }, [sessions, recent, batch, showBatch, starred, filter, providerFilter, project, model, range, scope]);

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

  const { rows, groups, starts } = useMemo(
    () => libraryRows(filtered, collapsed, scope === 'recent'), [filtered, collapsed, scope]);

  const listRef = useRef<HTMLDivElement>(null);
  const list = useVirtualizer({
    count: rows.length,
    getScrollElement: () => listRef.current,
    scrollPaddingStart: HEADER_HEIGHT,
    getItemKey: useCallback((i: number) => rows[i].session.id, [rows]),
    estimateSize: (i) => ROW_HEIGHT + (starts.has(i) ? HEADER_HEIGHT : 0),
    initialRect: { width: 300, height: 720 },
    overscan: 8,
  });
  const visible = list.getVirtualItems();
  const first = visible[0]?.index ?? 0;
  const end = (visible.at(-1)?.index ?? -1) + 1;
  useLayoutEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [filter, providerFilter, model, project, range, scope, showBatch]);
  useLayoutEffect(() => { pending.current = selectedId ?? undefined; }, [selectedId]);
  useLayoutEffect(() => {
    if (!selectedId || pending.current !== selectedId) return;
    const index = rows.findIndex(r => r.session.id === selectedId);
    if (index < 0) {
      if (filtered.some(s => s.id === selectedId) && collapsed.size) {
        const group = libraryRows(filtered, new Set(), scope === 'recent').rows.find(r => r.session.id === selectedId)?.group;
        if (group && collapsed.has(group)) setCollapsed(prev => { const next = new Set(prev); next.delete(group); return next; });
      }
      return;
    }
    list.scrollToIndex(index, { align: 'auto' });
    pending.current = undefined;
  }, [selectedId, filtered, rows, list, collapsed, scope]);

  const reset = (provider?: string) => {
    setFilter('');
    setScope('all');
    setProviderFilter(new Set(provider ? [provider] : []));
    setModel('');
    setRange('');
    setProject('');
    setAdvanced(false);
    setShowBatch(false);
    setCollapsed(new Set());
  };
  const finishImport = (id?: string, provider?: string, ids: string[] = []) => {
    setImportOpen(false);
    setBatch(ids.length > 1 ? ids : []);
    reset(provider);
    if (ids.length > 1) setShowBatch(true);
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
      <div className="library-resize" role="separator" aria-orientation="vertical" aria-label="Session library width"
        tabIndex={0} aria-valuemin={288} aria-valuemax={520} aria-valuenow={width}
        title="Drag to resize · Double-click to reset"
        onDoubleClick={() => onResize?.(326)}
        onKeyDown={e => {
          if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            e.preventDefault();
            onResize?.(width + (e.key === 'ArrowRight' ? 16 : -16));
          }
        }}
        onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)}
        onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) onResize?.(e.clientX); }}
      />
      <div className="library-header">
        <div className="library-title">
          <button className="app-name" onClick={onHome} title="Home" aria-label="Home"><IconHome />Trace Review</button>
          <span className="session-count" title={hasFilters ? filtered.length + ' matches / ' + sessions.length + ' sessions' : sessions.length + ' sessions'} aria-live="polite">{hasFilters ? filtered.length + ' / ' : ''}{sessions.length}</span>
        </div>
        <div className="library-actions">
          {selectedId && <button className="icon-btn" aria-label="Locate current session" title="Locate current session"
            onClick={() => { pending.current = selectedId; reset(); }}><IconLocate /></button>}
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
          onComplete={(id, ids) => finishImport(id, undefined, ids)}
          onCancel={() => {
            setImportOpen(false);
            importToggle.current?.focus();
          }}
        />
      )}

      <div className="library-search">
        <IconSearch size={14} className="field-icon" />
        <input aria-label="Search sessions" placeholder="Title, model, project, ID…" value={filter}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Escape') setFilter('');
            if (e.key === 'Enter' && filtered[0]) onSelect(filtered[0].id);
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              listRef.current?.querySelector<HTMLButtonElement>('.session-item')?.focus();
            }
          }} />
        {filter && <button className="icon-btn clear-query" aria-label="Clear session search" onClick={() => setFilter('')}><IconClose /></button>}
      </div>
      <div className="library-scopes">
        {(['all', 'recent', 'favorites'] as const).map(name => (
          <button key={name} aria-pressed={scope === name && (name !== 'all' || !hasFilters)} title={name === 'all' ? 'Clear all filters' : undefined}
            onClick={() => { if (name === 'all') reset(); else setScope(name); }}>
            {name === 'all' ? 'All' : name === 'recent' ? 'Recent' : 'Favorites'}
          </button>
        ))}
        <button aria-expanded={advanced} aria-label="Library filters" className={advancedCount ? 'applied' : ''}
          onClick={() => setAdvanced(!advanced)}><IconFilters size={13} /> Filters{advancedCount ? ' · ' + advancedCount : ''}</button>
      </div>
      {advanced && (
        <div className="library-advanced">
          <select aria-label="Project" value={project} onChange={e => setProject(e.target.value)}>
            <option value="">All projects</option>
            {projects.map(p => <option key={p} value={p}>{p}</option>)}
          </select>
          <select aria-label="Model" value={model} onChange={e => setModel(e.target.value)}>
            <option value="">All models</option>
            {models.map(m => <option key={m} value={m}>{m}</option>)}
          </select>
          <select aria-label="Updated" value={range} onChange={e => setRange(e.target.value)}>
            <option value="">Any date</option><option value="today">Today</option>
            <option value="7">Last 7 days</option><option value="30">Last 30 days</option>
          </select>
          <button onClick={() => reset()}>Reset all</button>
        </div>
      )}
      {batch.length > 0 && <div className="batch-info">
        <button onClick={() => { reset(); setShowBatch(!showBatch); }}>
          {showBatch ? 'Showing ' + batch.length + ' imported · Show all' : 'View last import (' + batch.length + ')'}
        </button>
        <button aria-label="Dismiss last import" onClick={() => { setBatch([]); setShowBatch(false); }}><IconClose size={12} /></button>
      </div>}

      <div className={`provider-chips ${providerFilter.size > 0 ? 'filtering' : ''}`}>
        {chipProviders.map(providerChip)}
        <HarborImport
          openRef={openGuide}
          busy={importing}
          onBusy={setImporting}
          onComplete={id => finishImport(id, 'harbor')}
        >
          {counts.harbor ? providerChip('harbor') : null}
        </HarborImport>
      </div>

      {!importing && providerFilter.size === 1 && providerFilter.has('harbor') && filtered.length > 0 && (
        <HarborSelection key={JSON.stringify([filter, project, model, range, scope, filtered.map(s => s.id)])} sessions={filtered} selectedId={selectedId} onRemoved={ids => {
          onRemoved(ids);
          if (ids.length === counts.harbor) setProviderFilter(new Set());
          setFilter('');
          setImportOpen(false);
        }} />
      )}
      <div className="library-list" ref={listRef}>
        {groups.length === 0 && <div className="library-empty">
          {refreshing ? 'Scanning…' : failed ? 'Scan failed. Rescan to retry.' : !sessions.length ? 'No sessions yet.' : scope === 'favorites' && !favorites.length
            ? 'Star a session to save it here.' : 'No sessions match.'}
          {hasFilters && <button onClick={() => reset()}>Clear filters</button>}
          {filter && <p>Open a session and press ⌘F to search its events.</p>}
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
                  {rows.slice(from, to).map(({ session: s, group, count }) => (
                    <div className={`session-row${group ? ' grouped' : ''}`} key={s.id}>
                      {group === s.id && <button className="group-toggle"
                        aria-label={`Group of ${count} sessions`} aria-expanded={!collapsed.has(group)}
                        title={`${count} sessions with this title`} onClick={() => {
                          setCollapsed(prev => {
                            const next = new Set(prev);
                            if (!next.delete(group)) next.add(group);
                            return next;
                          });
                        }}><IconChevron size={12} />{count}</button>}
                      <SessionItem s={s} label={labelFor(s.id)} active={s.id === selectedId} onSelect={onSelect}
                        grouped={!!group} first={group === s.id} />
                      <button className={`star-btn${starred.has(s.id) ? ' starred' : ''}`}
                        aria-label={starred.has(s.id) ? 'Remove favorite' : 'Add favorite'}
                        title={starred.has(s.id) ? 'Remove favorite' : 'Add favorite'}
                        aria-pressed={starred.has(s.id)} onClick={() => onFavorite?.(s.id)}><IconStar /></button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}));

const SessionItem = memo(function SessionItem({ s, label, active, onSelect, grouped, first }: {
  label: string;
  grouped: boolean;
  first: boolean;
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
        <span className="session-title" title={[s.title, s.preview].filter(Boolean).join('\n')}>
          {grouped && !first && s.preview ? s.preview : s.title}
        </span>
        {s.harbor?.reward !== undefined && <span className="harbor-reward" title="Reward">R {s.harbor.reward}</span>}
      </div>
      <div className="session-meta">
        <span className="session-project" title={s.filePath}>
          {first && s.preview ? s.preview : s.project + (s.gitBranch ? ' · ' + s.gitBranch : '')}
        </span>
        <span className="session-id" title={s.id}>#{label}</span>
      </div>
      <div className="session-stats">
        <span className={`session-provider provider-${s.provider}`} title={PROVIDER_LABEL[s.provider] ?? s.provider}>
          {PROVIDER_ABBR[s.provider] ?? s.provider.slice(0, 2).toUpperCase()}
        </span>
        {s.harbor ? <span>{s.harbor.steps} steps</span> : <span title={fmtDateTime(new Date(s.mtimeMs).toISOString())}>{grouped
          ? new Date(s.mtimeMs).toLocaleTimeString([], { hour12: false }) : relativeTime(s.mtimeMs)}</span>}
        {s.endedAt && s.startedAt && <span title="Elapsed time, including idle gaps">{fmtDuration(Date.parse(s.endedAt) - Date.parse(s.startedAt))}</span>}
        <span>{fmtBytes(s.fileSizeBytes)}</span>
        {s.models.length > 0 && (
          <span className="session-model" title={s.models.join(', ')}>
            {s.models[0]}
          </span>
        )}
      </div>
    </button>
  );
});
