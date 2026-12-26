import { useMemo, useRef, useState } from 'react';
import type { TraceEvent, UserMessageEvent } from '../types.js';
import { fmtDateTime } from '../format.js';
import { isFailure } from '../navigation.js';
import { IconClose, IconList } from './Icons.js';

function promptTitle(e: UserMessageEvent) {
  const text = e.text.trim();
  const request = text.startsWith('# Files mentioned') ? text.split('## My request:')[1] : '';
  return (request?.trim() || text || (e.hasImages ? 'Image attachment' : 'User message')).replace(/\s+/g, ' ');
}

export function RunNavigator({ events, onJump }: {
  events: TraceEvent[];
  onJump: (id: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const { prompts, error, answer } = useMemo(() => {
    const prompts = events.filter((e): e is UserMessageEvent => e.kind === 'user_message')
      .map((e, index) => ({ e, index, text: promptTitle(e) }));
    const lastPrompt = prompts.at(-1)?.e.seq ?? -1;
    let answer: TraceEvent | undefined;
    for (let i = events.length - 1; i >= 0 && events[i].seq > lastPrompt; i--) {
      const e = events[i];
      if (e.kind !== 'assistant_message' || !e.text.trim()) continue;
      answer ??= e;
      if (e.agentId === 'main') { answer = e; break; }
    }
    return { prompts, error: events.find(isFailure), answer };
  }, [events]);

  const term = query.trim().toLowerCase();
  const matches = term ? prompts.filter(p => p.text.toLowerCase().includes(term)) : prompts;
  const choose = (id: string) => {
    dialog.current?.close();
    onJump(id);
  };
  return (
    <nav className="run-jumps" aria-label="Jump within session">
      <button disabled={!prompts.length} onClick={() => onJump(prompts[0].e.id)}>First prompt</button>
      <button disabled={!error} onClick={() => error && onJump(error.id)}>First error</button>
      <button disabled={!answer} title="Last assistant message after the latest prompt"
        onClick={() => answer && onJump(answer.id)}>Final answer</button>
      <button className="prompts-btn" aria-haspopup="dialog" disabled={!prompts.length}
        onClick={() => { setOpen(true); dialog.current?.showModal(); field.current?.focus(); }}>
        <IconList size={13} /> Prompts ({prompts.length})
      </button>
      <dialog ref={dialog} className="prompt-directory" aria-label="User messages"
        onKeyDown={e => e.stopPropagation()}
        onClose={() => { setOpen(false); setQuery(''); }}>
        <header>
          <strong>User messages ({matches.length})</strong>
          <button className="icon-btn" aria-label="Close user messages" onClick={() => dialog.current?.close()}><IconClose /></button>
        </header>
        <input aria-label="Find a prompt" placeholder="Find a prompt…" value={query}
          ref={field}
          onChange={e => setQuery(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && matches.length) {
              e.preventDefault();
              choose(matches[0].e.id);
            }
          }} />
        {open && <div className="prompt-list">
          {!matches.length && <p>No matching user messages.</p>}
          {matches.map(({ e, index, text }) => (
            <button key={e.id} onClick={() => choose(e.id)}>
              <span>#{index + 1}</span><span>{text}</span><time>{fmtDateTime(e.timestamp)}</time>
            </button>
          ))}
        </div>}
      </dialog>
    </nav>
  );
}
