import { useState } from 'react';
import { api } from '../api.js';

// A browser file input hides the original path. The app can open a trace
// in place so live tailing and sibling files (OpenCode, SQLite) still work.
declare global {
  interface Window {
    webkit?: { messageHandlers?: { chooseTrace?: { postMessage(body: null): Promise<string | null> } } };
  }
}

export function LocalImport({ busy, onBusy, onComplete, onCancel }: {
  busy: boolean;
  onBusy: (busy: boolean) => void;
  onComplete: (id: string | undefined, ids: string[]) => void;
  onCancel: () => void;
}): JSX.Element {
  const picker = window.webkit?.messageHandlers?.chooseTrace;
  const [path, setPath] = useState('');
  const [error, setError] = useState('');

  async function open(choose: boolean) {
    onBusy(true);
    setError('');
    try {
      const target = choose ? await picker?.postMessage(null) : path.trim();
      if (!target) return;
      setPath(target);
      const { sessions } = await api.importPath(target);
      onComplete(sessions.length === 1 ? sessions[0].id : undefined, sessions.map(s => s.id));
    } catch (e) {
      const message = (e as Error).message;
      setError(message.startsWith('ENOENT') ? 'File or folder not found. Check the path and try again.' : message);
    } finally {
      onBusy(false);
    }
  }

  return (
    <form
      className="import-box"
      aria-label="Import local traces"
      onSubmit={e => { e.preventDefault(); void open(false); }}
      onKeyDown={e => { if (e.key === 'Escape' && !busy) onCancel(); }}
    >
      {picker && <button type="button" disabled={busy} onClick={() => void open(true)}>Choose file or folder…</button>}
      <div className="import-path">
        <input
          autoFocus
          disabled={busy}
          aria-label="Trace file or folder path"
          placeholder="File or folder path"
          value={path}
          onChange={e => {
            setError('');
            setPath(e.target.value);
          }}
        />
        <button type="submit" disabled={busy || !path.trim()}>Open</button>
      </div>
      <div className="import-hint">Auto-detects Claude Code, Codex, OpenCode, pi, Antigravity and generic traces.</div>
      {error && <div className="import-error" role="alert">{error}</div>}
    </form>
  );
}
