import type { FileChangeSummary, TraceRun } from '../types.js';
import { PROVIDER_LABEL, fmtBytes, fmtDuration, fmtTokens, fmtDateTime } from '../format.js';
import { IconBranch } from './Icons.js';

export function RunHeader({
  run,
  fileChanges,
  onShowFiles,
  onNextError,
  filesOpen,
}: {
  run: TraceRun;
  fileChanges: FileChangeSummary[];
  onNextError: () => void;
  onShowFiles: () => void;
  filesOpen: boolean;
}): JSX.Element {
  const u = run.usage;
  const s = run.stats;
  return (
    <div className="run-header">
      <div className="run-header-main">
        <div className="run-title-line">
          {run.live && <span className="live-badge">LIVE</span>}
          <h1 className="run-title" title={run.title}>
            {run.title}
          </h1>
        </div>
        <div className="run-sub">
          <span className="run-provider">{PROVIDER_LABEL[run.provider] ?? run.provider}</span>
          {run.harbor && (
            <>
              <span className="harbor-label">{run.harbor.format} · {run.harbor.steps} steps</span>
              {run.harbor.reward !== undefined && <span className="harbor-reward">Reward {run.harbor.reward}</span>}
              {run.harbor.status && <span>{run.harbor.status}</span>}
              {run.harbor.agent && <span>{run.harbor.agent}</span>}
            </>
          )}
          <span title={run.harbor ? run.project : run.cwd ?? ''}>{run.project}</span>
          {run.gitBranch && (
            <span className="git-branch" title={run.gitRepo ?? ''}>
              <IconBranch size={12} />
              {run.gitBranch}
            </span>
          )}
          {run.notes?.map((n) => (
            <span key={n} className="run-note">
              {n}
            </span>
          ))}
          {run.models.length > 0 && <span className="run-models">{run.models.join(' · ')}</span>}
          {run.costUSD !== undefined && (
            <span className="run-cost" title="Reported session cost">${run.costUSD.toFixed(2)}</span>
          )}
          {run.linesAdded !== undefined && run.linesRemoved !== undefined && (
            <span className="run-lines" title="Lines added / removed (cost-state)">
              +{run.linesAdded} −{run.linesRemoved}
            </span>
          )}
          {run.prLinks?.map((pr) =>
            isSafeHttpUrl(pr.url) ? (
              <a
                key={pr.url}
                className="run-pr"
                href={pr.url}
                target="_blank"
                rel="noreferrer"
                title={pr.url}
              >
                {pr.label}
              </a>
            ) : null,
          )}
          {(!run.harbor || run.startedAt) && (
            <span className="run-range">{fmtDateTime(run.startedAt)} → {runDateTimeEnd(run)}</span>
          )}
        </div>
      </div>
      <div className="run-stats">
        {/* Primary: how long, how many model calls, how much work, did anything fail. */}
        <div className="stat-group primary">
          <Stat label="Elapsed" value={fmtDuration(run.durationMs)} title="Full time span, including idle time" />
          <Stat label="Active" value={run.activeMs ? '≈' + fmtDuration(run.activeMs) : '—'}
            title={run.activeMs ? 'Estimate from request events up to 5 minutes apart and timed tools. Overlaps counted once.' : 'Not enough timed events to estimate active time'} />
          <Stat label="Requests" value={String(s.requests)} />
          <Stat label="Tools" value={String(s.toolCalls)} />
          {s.errors ? (
            <button className="stat bad" title="Jump to next error" onClick={onNextError}>
              <span className="stat-value">{s.errors}</span>
              <span className="stat-label">Errors</span>
            </button>
          ) : <Stat label="Errors" value="0" cls="zero" />}
        </div>
        <div className="stat-group secondary">
          <Stat label="Events" value={String(s.events)} />
          <Stat label="Commands" value={String(s.commandsRun)} />
          <Stat label="Synthetic" value={String(s.syntheticMessages)} cls={s.syntheticMessages > 0 ? 'warn' : 'zero'} />
          <Stat label="Tokens" value={fmtTokens(u.totalTokens)} title={`in ${fmtTokens(u.inputTokens)} · out ${fmtTokens(u.outputTokens)} · cache-read ${fmtTokens(u.cachedInputTokens)} · cache-write ${fmtTokens(u.cacheWriteTokens)} · reasoning ${fmtTokens(u.reasoningTokens)}`} />
        </div>
        <div className="run-stats-right">
          <span className="run-fileinfo" title={run.filePath}>
            {run.fileName} · {fmtBytes(run.fileSizeBytes)}
          </span>
          {run.warnings.length > 0 && (
            <span className="run-warnings" title={run.warnings.join('\n')}>
              ⚠ {run.warnings.length} note{run.warnings.length > 1 ? 's' : ''}
            </span>
          )}
          <button className={`files-btn ${filesOpen ? 'on' : ''}`} onClick={onShowFiles} title="Files changed" aria-pressed={filesOpen}>
            Files ({fileChanges.length})
          </button>
        </div>
      </div>
    </div>
  );
}

function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function runDateTimeEnd(run: TraceRun): string {
  if (!run.endedAt) return '—';
  const d = new Date(run.endedAt);
  if (!run.startedAt || new Date(run.startedAt).toDateString() !== d.toDateString()) return fmtDateTime(run.endedAt);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
}

function Stat({ label, value, cls, title }: { label: string; value: string; cls?: string; title?: string }): JSX.Element {
  return (
    <div className={`stat ${cls ?? ''}`} title={title ?? `${label}: ${value}`}>
      <span className="stat-value">{value}</span>
      <span className="stat-label">{label}</span>
    </div>
  );
}
