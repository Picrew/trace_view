import { useEffect, useRef, useState } from 'react';
import type { SearchMatch } from '../api.js';
import { fmtTime } from '../format.js';
import { Highlight } from '../highlight.js';
import { ReadError } from './TraceSource.js';
import { IconSearch } from './Icons.js';

const PRIMARY = new Set(['user', 'assistant', 'tools', 'errors']);

export const FILTER_DEFS: Array<{ id: string; label: string }> = [
  { id: 'user', label: 'User' },
  { id: 'assistant', label: 'Assistant' },
  { id: 'reasoning', label: 'Reasoning' },
  { id: 'tools', label: 'Tools' },
  { id: 'bash', label: 'Bash' },
  { id: 'read', label: 'Read' },
  { id: 'edit', label: 'Edit/Write' },
  { id: 'grep', label: 'Search' },
  { id: 'mcp', label: 'MCP' },
  { id: 'errors', label: 'Errors' },
  { id: 'synthetic', label: 'Synthetic' },
  { id: 'compaction', label: 'Compaction' },
  { id: 'system', label: 'System' },
  { id: 'requests', label: 'Requests' },
];

export function FilterBar({
  filters,
  onToggle,
  onRestore,
  restoreLabel,
  search,
  onSearch,
  onSearchAll,
  matches,
  matchIndex,
  onStepMatch,
  onSelectMatch,
  searching,
  searchError, retrySearch,
  hiddenMatchCount = 0,
  total,
  shown,
}: {
  filters: ReadonlySet<string>;
  onRestore?: () => void;
  restoreLabel: string;
  onToggle: (id: string) => void;
  search: string;
  onSearch: (q: string) => void;
  onSearchAll: () => void;
  matches: SearchMatch[];
  matchIndex: number;
  onStepMatch: (delta: number) => void;
  /** Jump to an exact match (popover click) — sets the active index too. */
  onSelectMatch: (index: number) => void;
  searching: boolean;
  searchError?: string;
  retrySearch: () => void;
  hiddenMatchCount?: number;
  total: number;
  shown: number;
}): JSX.Element {
  const [more, setMore] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [page, setPage] = useState(0);
  const start = Math.min(page, Math.max(0, Math.floor((matches.length - 1) / 50))) * 50;
  useEffect(() => { setPage(Math.max(0, Math.floor(matchIndex / 50))); }, [matchIndex, search]);
  const activeId = matchIndex >= 0 && matchIndex < matches.length ? matches[matchIndex].eventId : null;

  // ⌘F / Ctrl+F focuses the search box (unless something editable is focused).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
        const el = document.activeElement;
        const editable = el instanceof HTMLElement && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
        e.preventDefault();
        if (!editable) inputRef.current?.focus();
        else inputRef.current?.select();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Keep the active match visible inside the popover list.
  useEffect(() => {
    const el = listRef.current?.querySelector('.search-result.active');
    if (!el && listRef.current) listRef.current.scrollTop = 0;
    // jsdom (tests) does not implement scrollIntoView.
    if (el instanceof HTMLElement && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
  }, [activeId, start, popoverOpen]);

  const onInputKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape') {
      if (search) onSearch('');
      else inputRef.current?.blur();
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      stepAndCollapse(e.shiftKey ? -1 : 1);
      return;
    }
    if (e.key === 'ArrowDown' && matches.length > 0) {
      e.preventDefault();
      // Collapsed by auto-dismiss: ↓ re-opens the candidate list. While
      // open it steps to the next match.
      if (!popoverOpen) openPopover();
      else stepAndCollapse(1);
    }
  };

  // The popover is anchored to focus: typing keeps it open, leaving the field
  // dismisses it. Blur fires before click on the result row — delay long
  // enough for the pointer to land, cancel if focus comes back.
  const blurTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openPopover = () => {
    if (blurTimer.current) clearTimeout(blurTimer.current);
    setPopoverOpen(true);
  };
  const closePopover = () => {
    if (blurTimer.current) clearTimeout(blurTimer.current);
    setPopoverOpen(false);
  };
  const scheduleClose = () => {
    if (blurTimer.current) clearTimeout(blurTimer.current);
    blurTimer.current = setTimeout(() => setPopoverOpen(false), 180);
  };
  useEffect(() => () => {
    if (blurTimer.current) clearTimeout(blurTimer.current);
  }, []);

  // Results landed for the query the user just typed: the interesting thing
  // is now the highlighted row in the trajectory, not the candidate list —
  // collapse the popover (it would sit right on top of the scrolled-to row).
  const wasSearching = useRef(false);
  useEffect(() => {
    if (wasSearching.current && !searching && matches.length && document.activeElement === inputRef.current) {
      closePopover();
    }
    wasSearching.current = searching;
  }, [searching, matches.length]);

  // Stepping through matches moves the action to the trajectory — the
  // popover only blocks the view there, so it collapses and stays down
  // until the user types again.
  const stepAndCollapse = (delta: number) => {
    closePopover();
    onStepMatch(delta);
  };

  return (
    <div className="filter-bar">
      <div className={`filter-chips ${more ? 'expanded' : ''}`} role="toolbar" aria-label="Event filters">
        <button
          className={`filter-chip ${filters.size === 0 ? 'on' : ''}`}
          aria-pressed={filters.size === 0}
          onClick={() => onToggle('__all')}
        >
          All
        </button>
        {FILTER_DEFS.map(f => (
          <button
            key={f.id}
            className={`filter-chip ${PRIMARY.has(f.id) ? 'primary' : 'extra'} ${filters.has(f.id) ? 'on' : ''}`}
            aria-pressed={filters.has(f.id)}
            onClick={() => onToggle(f.id)}
          >
            {f.label}
          </button>
        ))}
        <button className="filter-chip more" aria-expanded={more} onClick={() => setMore(!more)}>
          {more ? 'Less' : 'More'}
        </button>
        {onRestore && <button className="filter-chip restore" onClick={onRestore}>{restoreLabel}</button>}
      </div>
      <div className="filter-right">
        <span className={`filter-count ${shown !== total ? 'filtered' : ''}`} title="Events shown / total">
          {shown}/{total}
        </span>
        <div className="search-box">
          <IconSearch size={13} className="field-icon" />
          <input
            ref={inputRef}
            aria-label="Search events"
            placeholder="Search this run…  ⌘F"
            value={search}
            onChange={(e) => { openPopover(); onSearch(e.target.value); }}
            onKeyDown={onInputKey}
            onFocus={openPopover}
            onBlur={scheduleClose}
          />
          {searching && <span className="search-spinner" />}
          {search.trim() && !searching && !searchError && (
            <span className="search-nav" aria-label={`Match ${matchIndex + 1} of ${matches.length}`}>
              {hiddenMatchCount > 0 && (
                <button className="search-hidden-btn" title={`${hiddenMatchCount} more outside current filters`}
                  onClick={onSearchAll}>All +{hiddenMatchCount}</button>
              )}
              <button className="search-nav-btn" title="Previous match (Shift+Enter)" aria-label="Previous match" disabled={!matches.length} onClick={() => stepAndCollapse(-1)}>
                ‹
              </button>
              <button className="search-nav-count" aria-label="Search results" title="Show matches" aria-expanded={popoverOpen}
                onMouseDown={e => e.preventDefault()}
                onClick={() => { if (popoverOpen) closePopover(); else { inputRef.current?.focus(); openPopover(); } }}>
                {matchIndex + 1}/{matches.length}
              </button>
              <button className="search-nav-btn" title="Next match (Enter)" aria-label="Next match" disabled={!matches.length} onClick={() => stepAndCollapse(1)}>
                ›
              </button>
            </span>
          )}
          {searchError && <ReadError message={searchError} retry={retrySearch} />}
          {search.trim() && !searchError && !searching && popoverOpen && (
            <div className="search-results" onMouseDown={e => e.preventDefault()}>
              <div className="search-results-header">
                {matches.length} match{matches.length === 1 ? '' : 'es'}
                {matches.length > 50 && (
                  <span className="search-pages">
                    <button disabled={!start} onClick={() => setPage(start / 50 - 1)}>Previous</button>
                    {start + 1}–{Math.min(start + 50, matches.length)}
                    <button disabled={start + 50 >= matches.length} onClick={() => setPage(start / 50 + 1)}>Next</button>
                  </span>
                )}
                {hiddenMatchCount > 0 && (
                  <button className="search-results-show" onClick={onSearchAll}>
                    · {hiddenMatchCount} outside filters (Search all)
                  </button>
                )}
              </div>
              <div className="search-results-list" ref={listRef}>
                {matches.slice(start, start + 50).map((m, i) => (
                  <button
                    key={m.eventId}
                    className={`search-result ${matchIndex === start + i ? 'active' : ''}`}
                    onClick={() => { closePopover(); onSelectMatch(start + i); }}
                  >
                    <span className={`kind-dot kind-${m.kind}`} />
                    <span className="search-result-meta">
                      {m.kind === 'tool_call' || m.kind === 'tool_result' ? m.toolName : m.kind.replace('_message', '').replace('_', ' ')}
                    </span>
                    <span className="search-result-snippet">
                      <Highlight text={m.snippet} query={search.replace(/\s+/g, ' ')} />
                    </span>
                    {m.timestamp && <span className="search-result-time">{fmtTime(m.timestamp)}</span>}
                  </button>
                ))}
                {matches.length === 0 && !searching && <div className="search-empty">No matches.</div>}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
