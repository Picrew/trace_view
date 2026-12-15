import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, type SearchMatch } from './api.js';

const LIMIT = 200;
const EMPTY: SearchMatch[] = [];

interface Results {
  revision: string;
  query: string;
  through: number;
  matches: SearchMatch[];
  truncated: boolean;
}

/** A revision starts a new search. Appends only extend the current result set.
 * Depend on whether work is pending, so a busy stream cannot starve a search.
 */
export function useTraceSearch(
  runId: string | null,
  revision: string | undefined,
  lastSeq: number,
  query: string,
  onFirstHit: (id: string) => void,
  initialMatchId?: string,
) {
  // Filter changes must not restart a pending query on a busy live stream.
  const firstHit = useRef(onFirstHit);
  const resume = useRef(initialMatchId);
  const initialQuery = useRef(query);
  useLayoutEffect(() => { firstHit.current = onFirstHit; }, [onFirstHit]);
  const [result, setResult] = useState<Results | null>(null);
  const [matchIndex, setMatchIndex] = useState(-1);
  const [searching, setSearching] = useState(false);
  const current = result?.revision === revision && result?.query === query ? result : null;
  const pending = !current || (!current.truncated && lastSeq > current.through);

  useEffect(() => {
    if (initialQuery.current !== query) resume.current = undefined;
    if (!runId || !revision || !query) {
      setResult(null);
      setMatchIndex(-1);
      setSearching(false);
      return;
    }
    if (!pending) {
      setSearching(false);
      return;
    }
    const previous = current?.matches ?? EMPTY;
    const controller = new AbortController();
    const { signal } = controller;
    setSearching(!current);
    const timer = setTimeout(async () => {
      try {
        const page = await api.search(runId, query, current?.through ?? -1, Math.max(1, LIMIT - previous.length), signal);
        if (signal.aborted) return;
        const combined = previous.concat(page.matches);
        setResult({
          revision, query, through: page.through, matches: combined.slice(0, LIMIT),
          truncated: page.truncated || combined.length > LIMIT,
        });
        if (!previous.length) {
          const restored = combined.findIndex(m => m.eventId === resume.current);
          resume.current = undefined;
          setMatchIndex(restored >= 0 ? restored : combined.length ? 0 : -1);
          if (combined.length && restored < 0) firstHit.current(combined[0].eventId);
        }
      } catch {
        if (!signal.aborted && !current) setMatchIndex(-1);
      } finally {
        if (!signal.aborted) setSearching(false);
      }
    }, current ? 0 : 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [runId, revision, query, current, pending]);

  return {
    matches: current?.matches ?? EMPTY,
    matchIndex: current ? matchIndex : -1,
    setMatchIndex,
    searching,
    searchTruncated: current?.truncated ?? false,
  };
}
