import type { SessionSummary } from '../types.js';
import { fmtBytes, fmtDateTime, PROVIDER_LABEL, relativeTime } from '../format.js';
import { sessionsById, sessionLabels } from '../library.js';
import { IconChevron, IconPlus, IconStar, IconTraceMark } from './Icons.js';

export function Home({ sessions, recent, favorites, onSelect, onLocal, onHarbor, refreshing, failed }: {
  sessions: SessionSummary[];
  recent: string[];
  favorites: string[];
  onSelect: (id: string) => void;
  onLocal: () => void;
  onHarbor: () => void;
  refreshing: boolean;
  failed: boolean;
}) {
  const labelFor = sessionLabels(sessions);
  const [last, ...previous] = sessionsById(sessions, recent);
  const starred = sessionsById(sessions, favorites);
  const active = sessions.filter(s => s.live && Date.now() - s.mtimeMs < 300_000);
  const section = (name: string, items: SessionSummary[], hint: string) => (
    <section className="home-section">
      <h3>{name}<span>{items.length}</span></h3>
      {hint && <p>{hint}</p>}
      <div className="home-list">
        {items.map(s => (
          <button key={s.id} onClick={() => onSelect(s.id)} title={s.preview ?? s.fileName}>
            <span className="home-name">{s.title}</span>
            <span className="home-date" title={fmtDateTime(new Date(s.mtimeMs).toISOString())}>{relativeTime(s.mtimeMs)}</span>
            <span className="home-meta">{PROVIDER_LABEL[s.provider]} · {s.project} · #{labelFor(s.id)}</span>
          </button>
        ))}
      </div>
    </section>
  );
  return (
    <div className="home">
      <div className="home-content">
        <div className="home-header">
          <IconTraceMark size={29} />
          <h2>Trace Review</h2>
          <div className="home-actions">
            <button onClick={onLocal}><IconPlus size={13} /> Open local</button>
            <button onClick={onHarbor}>Import Harbor</button>
          </div>
        </div>
        {last && (
          <button className="resume" onClick={() => onSelect(last.id)}>
            <span className="resume-label">Continue reviewing <IconChevron size={13} /></span>
            <strong>{last.title}</strong>
            <span className="home-meta">{PROVIDER_LABEL[last.provider]} · {last.project} · #{labelFor(last.id)} · {fmtBytes(last.fileSizeBytes)}</span>
          </button>
        )}
        {sessions.length ? (
          <>
            {previous.length > 0 && section('Recently opened', previous, '')}
            <div className="home-pair">
              {section('Active now', active, 'Based on updates in the last 5 minutes.')}
              <div className="home-favorites">
                {section('Favorites', starred, starred.length ? '' : 'Star a session in the library to keep it here.')}
                {!starred.length && <IconStar size={19} />}
              </div>
            </div>
            {!last && section('Latest sessions', sessions.slice(0, 6), '')}
          </>
        ) : (
          <div className="home-empty">
            {refreshing ? <><div className="loading-spinner" />Scanning local sessions…</> :
              failed ? 'Could not load your sessions. Rescan to retry.' :
              <><h3>No local sessions yet</h3><p>Open a trace file or folder, or import offline Harbor rollouts.</p>
                <p>Claude Code, Codex, OpenCode, pi and Antigravity are discovered automatically.</p></>}
          </div>
        )}
      </div>
    </div>
  );
}
