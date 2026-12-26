import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, readFailure, type SearchMatch } from './api.js';

const EMPTY: SearchMatch[] = [];
interface Results {
  revision: string;
  query: string;
  through: number;
  matches: SearchMatch[];
  error?: string;
}

/** Read every page through the visible snapshot's high-water mark. Appends
 * extend these results, including when a new result makes an old call
 * visible under Errors. Changing filters never restarts disk I/O.
 */
export function useTraceSearch(
  runId: string,
  revision: string,
  generation: string,
  lastSeq: number,
  query: string,
  visibleIds: ReadonlySet<string> | null,
  onFirstHit: (id: string) => void,
  initialMatchId?: string,
) {
  const [result, setResult] = useState<Results | null>(null);
  const [selectedId, setSelectedId] = useState(initialMatchId);
  const current = result?.revision === revision && result.query === query ? result : null;
  const pending = !!query && !current?.error && (!current || current.through < lastSeq);
  // Don't abort an unfinished search each time a busy live run appends.
  const latest = useRef(lastSeq);
  useLayoutEffect(() => { latest.current = lastSeq; }, [lastSeq]);

  useEffect(() => {
    if (!query) {
      setResult(null);
      return;
    }
    if (!pending) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(async () => {
      const until = latest.current;
      let after = current?.through ?? -1;
      const matches = current?.matches.slice() ?? [];
      try {
        while (!signal.aborted) {
          const page = await api.search(runId, query, after, until, generation, signal);
          if (signal.aborted) return;
          if (page.through <= after && (page.truncated || until > after)) throw new Error('Search made no progress');
          matches.push(...page.matches);
          after = page.through;
          if (!page.truncated) break;
        }
        if (!signal.aborted) setResult({ revision, query, through: after, matches });
      } catch (e) {
        if (!signal.aborted) setResult({ revision, query, through: after, matches, error: readFailure(e) });
      }
    }, current ? 0 : 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [runId, generation, revision, query, current, pending]);

  const all = current?.matches ?? EMPTY;
  const matches = useMemo(() => visibleIds ? all.filter(m => visibleIds.has(m.eventId)) : all, [all, visibleIds]);
  const index = useMemo(() => matches.findIndex(m => m.eventId === selectedId), [matches, selectedId]);
  const matchIndex = index < 0 && matches.length ? 0 : index;
  const firstHit = useRef(onFirstHit);
  useLayoutEffect(() => { firstHit.current = onFirstHit; }, [onFirstHit]);
  const resume = useRef(initialMatchId);
  const located = useRef(false);
  const previous = useRef({ query, revision });
  useEffect(() => {
    if (previous.current.query !== query || previous.current.revision !== revision) {
      previous.current = { query, revision };
      resume.current = undefined;
      located.current = false;
      setSelectedId(undefined);
    }
    if (located.current || !matches.length || current?.error) return;
    located.current = true;
    if (!resume.current || !matches.some(m => m.eventId === resume.current)) {
      setSelectedId(matches[0].eventId);
      firstHit.current(matches[0].eventId);
    }
  }, [query, revision, matches, current?.error]);

  return {
    matches, matchIndex,
    setMatchIndex: (i: number) => setSelectedId(matches[i]?.eventId),
    searching: pending && !current,
    searchError: current?.error,
    retrySearch: () => setResult(null),
    hiddenMatchCount: all.length - matches.length,
  };
}
