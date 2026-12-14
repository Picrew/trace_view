import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { statAgyDb } from './agy-projector.js';
import { opencodeStorageRoot } from './opencode-projector.js';
import type { TraceProvider } from './schema.js';

export interface SourceStamp {
  size: number;
  mtimeMs: number;
  identity?: string;
}

export function sameSource(a: SourceStamp, b: SourceStamp): boolean {
  return a.size === b.size && a.mtimeMs === b.mtimeMs && a.identity === b.identity;
}

export function fileStamp(st: Stats): SourceStamp {
  return { size: st.size, mtimeMs: st.mtimeMs, identity: `${st.dev}:${st.ino}` };
}

/** The library, detail cache and watcher must agree on what constitutes a change. */
export async function sourceStamp(file: string, provider?: TraceProvider): Promise<SourceStamp | null> {
  if (provider === 'agy') return statAgyDb(file);
  const st = await stat(file).catch(() => null);
  if (!st?.isFile()) return null;
  if (provider !== 'opencode') return fileStamp(st);

  // The session file need not change when a message or part is edited.
  // Hash sorted metadata, never read payloads just to test for freshness.
  const root = opencodeStorageRoot(file);
  const hash = createHash('sha256');
  let size = 0;
  let mtimeMs = 0;
  function include(name: string, entry: Stats) {
    size += entry.size;
    mtimeMs = Math.max(mtimeMs, entry.mtimeMs);
    hash.update(JSON.stringify([name, entry.ino, entry.size, entry.mtimeMs]));
  }

  async function includeDir(dir: string) {
    const names = (await readdir(dir).catch(() => [])).filter(n => n.endsWith('.json')).sort();
    for (let i = 0; i < names.length; i += 64) {
      const batch = names.slice(i, i + 64);
      const entries = await Promise.all(batch.map(n => stat(path.join(dir, n)).catch(() => null)));
      entries.forEach((entry, j) => { if (entry) include(batch[j], entry); });
    }
    return names;
  }

  include(file, st);
  const messages = await includeDir(path.join(root, 'message', path.basename(file, '.json')));
  for (const msg of messages) await includeDir(path.join(root, 'part', path.basename(msg, '.json')));
  return { size, mtimeMs, identity: hash.digest('hex') };
}
