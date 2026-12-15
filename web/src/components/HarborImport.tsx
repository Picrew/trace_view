import { useRef, useState } from 'react';
import { api } from '../api.js';
import type { HarborImportResult, SessionSummary } from '../types.js';

export function HarborImport({ onComplete, onBusy }: {
  onComplete: (id: string) => void;
  onBusy: (busy: boolean) => void;
}): JSX.Element {
  const picker = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [progress, setProgress] = useState('');
  const [reports, setReports] = useState<HarborImportResult[]>([]);

  async function importFiles(files: File[]) {
    if (!files.length || progress) return;
    onBusy(true);
    setReports([]);
    const results: HarborImportResult[] = [];
    // The browser streams one File at a time. A large batch never becomes one JS string.
    for (const [i, file] of files.entries()) {
      setProgress(`${i + 1}/${files.length} · ${file.name}`);
      try {
        const response = await api.importHarbor(file);
        results.push(...response.results);
      } catch (e) {
        results.push({ fileName: file.name, skipped: 1, issues: [(e as Error).message], imported: 0, duplicates: 0 });
      }
    }
    setReports(results);
    setProgress('');
    onBusy(false);
    const first = results.find(r => r.imported)?.firstId ?? results.find(r => r.firstId)?.firstId;
    if (first) onComplete(first);
  }

  const count = (key: 'imported' | 'duplicates' | 'skipped') => reports.reduce((n, report) => n + report[key], 0);
  return (
    <div className="harbor-import">
      <input
        ref={picker} type="file" multiple hidden accept=".json,.jsonl" aria-label="Harbor JSON or JSONL files"
        onChange={e => {
          void importFiles(Array.from(e.target.files ?? []));
          e.target.value = '';
        }}
      />
      <button
        className={`harbor-drop ${dragging ? 'over' : ''}`}
        disabled={!!progress}
        onClick={() => picker.current?.click()}
        onDragOver={e => { e.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={e => {
          e.preventDefault();
          setDragging(false);
          void importFiles(Array.from(e.dataTransfer.files));
        }}
      >
        <strong>{progress ? 'Importing Harbor rollouts…' : 'Import Harbor rollouts'}</strong>
        <span>{progress || 'Choose or drop one or more JSON / JSONL files'}</span>
      </button>
      <div className="import-hint">Saved locally in ~/.trace-review/harbor. Originals stay unchanged.</div>
      {reports.length > 0 && (
        <div className="harbor-report" role="status">
          {count('imported')} added · {count('duplicates')} already here · {count('skipped')} skipped
          {reports.map((report, i) => report.issues.length > 0 && (
            <div className="harbor-issue" key={i}>
              <strong>{report.fileName}</strong>
              {report.issues.map((issue, n) => <p key={n}>{issue}</p>)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Removal applies only to the explicit selection in the Harbor-only view. */
export function HarborSelection({ sessions, selectedId, onRemoved }: {
  sessions: SessionSummary[];
  selectedId: string | null;
  onRemoved: (ids: string[]) => void;
}): JSX.Element {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const current = sessions.find(session => session.id === selectedId);
  async function remove(ids: string[]) {
    setBusy(true);
    setError('');
    try {
      await api.removeHarbor(ids);
      setConfirm(false);
      onRemoved(ids);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="harbor-selection">
      <span>{sessions.length} offline rollout{sessions.length === 1 ? '' : 's'}</span>
      {confirm ? (
        <>
          <button disabled={busy} onClick={() => setConfirm(false)}>Cancel</button>
          <div className="harbor-remove-actions">
            {current && sessions.length > 1 && (
              <button className="danger" disabled={busy} onClick={() => remove([current.id])}>Current rollout</button>
            )}
            <button className="danger" disabled={busy} onClick={() => remove(sessions.map(s => s.id))}>
              Remove {sessions.length}
            </button>
          </div>
          <p>Remove local copies only. Original files are kept.</p>
        </>
      ) : (
        <button onClick={() => setConfirm(true)}>Remove copies…</button>
      )}
      {error && <p className="harbor-issue">{error}</p>}
    </div>
  );
}
