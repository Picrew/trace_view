import { useImperativeHandle, type Ref, useLayoutEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { HarborGuide } from './HarborGuide.js';
import { IconClose } from './Icons.js';
import { api } from '../api.js';
import type { HarborImportResult, SessionSummary } from '../types.js';

export function HarborImport({ children, busy, onComplete, onBusy, openRef }: {
  openRef?: Ref<() => void>;
  children: ReactNode;
  busy: boolean;
  onComplete: (id: string) => void;
  onBusy: (busy: boolean) => void;
}): JSX.Element {
  const guide = useRef<HTMLDialogElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [guideOpen, setGuideOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [progress, setProgress] = useState('');
  const [reports, setReports] = useState<HarborImportResult[]>([]);

  useImperativeHandle(openRef, () => () => { if (!busy) setGuideOpen(true); });
  useLayoutEffect(() => {
    if (guideOpen) guide.current?.showModal();
  }, [guideOpen]);

  async function importFiles(files: File[]) {
    if (!files.length || busy) return;
    guide.current?.close();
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

  const dropZone = {
    onDragOver(e: DragEvent) {
      e.preventDefault();
      setDragging(true);
    },
    onDragLeave(e: DragEvent) {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
    },
    onDrop(e: DragEvent) {
      e.preventDefault();
      setDragging(false);
      void importFiles(Array.from(e.dataTransfer.files));
    },
  };

  const count = (key: 'imported' | 'duplicates' | 'skipped') => reports.reduce((n, report) => n + report[key], 0);
  return (
    <>
      <div className={`harbor-import ${dragging ? 'over' : ''}`} {...dropZone}>
        {children}
        <button
          className={children ? 'harbor-drop' : 'harbor-drop provider-harbor'}
          aria-label="Import Harbor rollouts"
          title="View Harbor file examples and import JSON or JSONL"
          aria-haspopup="dialog"
          disabled={busy}
          onClick={() => setGuideOpen(true)}
        >
          {!children && <><span className="provider-dot" />Harbor</>}
          <span className="harbor-action">Import</span>
        </button>
      </div>
      <dialog
        ref={guide}
        aria-labelledby="harbor-guide-title"
        className={`harbor-guide ${dragging ? 'over' : ''}`}
        onClick={e => { if (e.target === e.currentTarget) e.currentTarget.close(); }}
        onKeyDown={e => e.stopPropagation()}
        onClose={() => {
          setGuideOpen(false);
          setDragging(false);
        }}
        {...dropZone}
      >
        <input
          ref={picker} type="file" multiple hidden accept=".json,.jsonl" aria-label="Harbor JSON or JSONL files"
          onChange={e => {
            void importFiles(Array.from(e.target.files ?? []));
            e.target.value = '';
          }}
        />
        {guideOpen && (
          <HarborGuide onChoose={() => picker.current?.click()} onClose={() => guide.current?.close()} />
        )}
      </dialog>
      {progress && <div className="harbor-report" role="status">Importing {progress}</div>}
      {reports.length > 0 && (
        <div className="harbor-report" role="status">
          <button className="icon-btn" aria-label="Dismiss import results" onClick={() => setReports([])}>
            <IconClose size={12} />
          </button>
          {count('imported')} added · {count('duplicates')} already here · {count('skipped')} skipped
          {reports.map((report, i) => report.issues.length > 0 && (
            <div className="harbor-issue" key={i}>
              <strong>{report.fileName}</strong>
              {report.issues.map((issue, n) => <p key={n}>{issue}</p>)}
            </div>
          ))}
        </div>
      )}
    </>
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
