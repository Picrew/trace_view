import type { FileChangeSummary } from '../types.js';
import { IconClose } from './Icons.js';
import { shortPath } from './Trajectory.js';

export function FilesPanel({
  fileChanges,
  onJump,
  onClose,
  selected,
}: {
  fileChanges: FileChangeSummary[];
  onClose: () => void;
  selected: string | null;
  onJump: (eventId: string) => void;
}): JSX.Element {
  const complete = fileChanges.every(f => !f.incompleteDiffstat);
  const totalAdd = fileChanges.reduce((a, f) => a + f.additions, 0);
  const totalDel = fileChanges.reduce((a, f) => a + f.deletions, 0);
  return (
    <div className="files-panel">
      <div className="inspector-header">
        <span className="inspector-title">
          Files Changed ({fileChanges.length})
          {complete && fileChanges.length > 0 && <span className="panel-sub diffstat">
            <span className="add">+{totalAdd}</span> <span className="del">−{totalDel}</span>
          </span>}
        </span>
        <button className="icon-btn" aria-label="Close files" onClick={onClose}><IconClose size={13} /></button>
      </div>
      {!fileChanges.length && <div className="inspector-empty">No file changes detected in this run.</div>}
      <div className="files-list">
        {fileChanges.map((f) => (
          <button key={f.path} className="file-row" aria-current={!!selected && f.eventIds.includes(selected)} onClick={() => onJump(f.eventIds[0])} title={f.path}>
            <span className={`change-tag change-${f.changeType}`}>{f.changeType}</span>
            <span className="file-path mono">{shortPath(f.path)}</span>
            {f.incompleteDiffstat ? <span title="Line counts unavailable">—</span> : <span className="diffstat">
              <span className="add">+{f.additions}</span> <span className="del">−{f.deletions}</span>
            </span>}
            {f.eventIds.length > 1 && <span className="file-times">×{f.eventIds.length}</span>}
          </button>
        ))}
      </div>
    </div>
  );
}
