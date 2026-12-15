import { readdir, stat, mkdir, writeFile, rename, readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { DiscoveredSession, SessionSummary, TraceProvider } from '../core/schema.js';
import { PARSER_VERSION } from '../core/schema.js';
import { summarizeTraceFile } from '../core/run-builder.js';
import { isZstdPath, ZSTD_SUPPORTED } from '../core/reader.js';
import { readAgyAnnotationTitle } from '../core/agy-projector.js';
import { looksLikeOpencodeSession } from '../core/opencode-projector.js';
import { sameSource, sourceStamp, type SourceStamp } from '../core/source-stamp.js';
import { HarborLibrary } from './harbor.js';
import { CodexTitleIndex } from './codex-index.js';

/** Persisted per-file summary cache to keep library scans cheap. */
interface CacheFile {
  version: 1;
  /** Parser version the entries were written with — a bump invalidates all of them. */
  parserVersion?: number;
  codexIndex?: SourceStamp | null;
  imports?: Record<string, TraceProvider>;
  entries: Record<string, SourceStamp & { summary: SessionSummary }>;
}

export interface LibraryDirs {
  claudeDir: string;
  codexDir: string;
  archivedCodexDir: string;
  opencodeDir: string;
  piDir: string;
  /** Primary Antigravity conversations dir (kept for single-dir callers). */
  agyDir?: string;
  /** All Antigravity conversation roots (Desktop App + CLI). */
  agyDirs?: string[];
  extraDirs: string[];
}

export function defaultDirs(): LibraryDirs {
  const home = os.homedir();
  const agyDesktopDir = path.join(home, '.gemini', 'antigravity', 'conversations');
  const agyCliDir = path.join(home, '.gemini', 'antigravity-cli', 'conversations');
  return {
    claudeDir: path.join(home, '.claude', 'projects'),
    codexDir: path.join(home, '.codex', 'sessions'),
    archivedCodexDir: path.join(home, '.codex', 'archived_sessions'),
    opencodeDir: path.join(home, '.local', 'share', 'opencode', 'storage'),
    piDir: path.join(home, '.pi', 'agent', 'sessions'),
    agyDir: agyDesktopDir,
    agyDirs: [agyDesktopDir, agyCliDir],
    extraDirs: [],
  };
}

function resolvedAgyDirs(dirs: LibraryDirs): string[] {
  const list = dirs.agyDirs && dirs.agyDirs.length > 0 ? dirs.agyDirs : dirs.agyDir ? [dirs.agyDir] : [];
  return [...new Set(list.filter(Boolean))];
}

export class Library {
  readonly harbor = new HarborLibrary();
  private cache = new Map<string, SourceStamp & { summary: SessionSummary }>();
  private summaries = new Map<string, SessionSummary>(); // runId → summary
  private byPath = new Map<string, SessionSummary>();
  private importedFiles = new Map<string, TraceProvider>();
  private cachePath: string;
  private lastScanMs = 0;
  private scanning: Promise<void> | null = null;
  private codexTitles = new CodexTitleIndex();
  private lastCodexIndexStats: { mtimeMs: number; size: number } | null = null;

  constructor(private dirs: LibraryDirs) {
    this.cachePath = path.join(os.homedir(), '.trace-review', 'cache.json');
  }

  updateDirs(dirs: Partial<LibraryDirs>): void {
    Object.assign(this.dirs, dirs);
  }

  getDirs(): LibraryDirs {
    return { ...this.dirs };
  }

  async loadCache(): Promise<void> {
    try {
      const raw = await readFile(this.cachePath, 'utf8');
      const parsed = JSON.parse(raw) as CacheFile;
      if (parsed.imports) this.importedFiles = new Map(Object.entries(parsed.imports));
      if (
        parsed.version === 1 &&
        parsed.entries &&
        typeof parsed.entries === 'object' &&
        parsed.parserVersion === PARSER_VERSION // older parser → stale summaries
      ) {
        this.cache = new Map(Object.entries(parsed.entries));
        this.lastCodexIndexStats = parsed.codexIndex ?? null;
      }
    } catch {
      /* first run or corrupt cache */
    }
  }

  private async saveCache(): Promise<void> {
    try {
      const dir = path.dirname(this.cachePath);
      await mkdir(dir, { recursive: true });
      const payload: CacheFile = {
        version: 1,
        parserVersion: PARSER_VERSION,
        imports: Object.fromEntries(this.importedFiles),
        codexIndex: this.lastCodexIndexStats,
        entries: Object.fromEntries(this.cache),
      };
      const tmp = `${this.cachePath}.tmp`;
      await writeFile(tmp, JSON.stringify(payload));
      await rename(tmp, this.cachePath);
    } catch {
      /* cache write failures are non-fatal */
    }
  }

  get(runId: string): SessionSummary | undefined {
    return this.summaries.get(runId) ?? this.harbor.sessions.get(runId);
  }

  findByPath(filePath: string): SessionSummary | undefined {
    return this.byPath.get(filePath);
  }

  all(): SessionSummary[] {
    return [...this.summaries.values(), ...this.harbor.sessions.values()].sort((a, b) =>
      b.mtimeMs - a.mtimeMs || (a.harbor?.record ?? 0) - (b.harbor?.record ?? 0));
  }

  get lastScan(): number {
    return this.lastScanMs;
  }

  /** Scan all configured roots. Concurrent, cache-aware. */
  async scan(force = false): Promise<void> {
    if (this.scanning) return this.scanning;
    this.scanning = this.doScan(force).finally(() => {
      this.scanning = null;
      this.lastScanMs = Date.now();
    });
    return this.scanning;
  }

  /** Returns immediately when a scan is already running (dedupes concurrent callers). */
  ensureFresh(maxAgeMs: number, rescanNow = false, rebuildCache = false): Promise<void> | null {
    if (rescanNow || rebuildCache || Date.now() - this.lastScanMs > maxAgeMs) {
      return this.scan(rebuildCache);
    }
    return null;
  }

  /** Wait until at least one library scan has completed (avoids cold-start 404s on deep links). */
  async waitInitialScan(): Promise<void> {
    if (this.lastScanMs > 0) return;
    if (this.scanning) {
      await this.scanning;
      return;
    }
    await this.scan(false);
  }

  private async doScan(force: boolean): Promise<void> {
    const files = new Set<string>();
    const opencodeFiles = new Set<string>();
    const agyFiles = new Set<string>();
    await collectJsonl(this.dirs.claudeDir, files, 2);
    await collectJsonl(this.dirs.codexDir, files, 4);
    await collectJsonl(this.dirs.archivedCodexDir, files, 1);
    await collectJsonl(this.dirs.piDir, files, 3);
    await collectOpencodeSessions(this.dirs.opencodeDir, files, opencodeFiles);
    const seenAgyNames = new Set<string>();
    for (const dir of resolvedAgyDirs(this.dirs)) {
      await collectAgyConversations(dir, files, agyFiles, seenAgyNames);
    }
    for (const dir of this.dirs.extraDirs) {
      await collectJsonl(dir, files, 4);
    }
    // Preserve manually imported files across refreshes (drop only if removed from disk).
    for (const [file, prov] of this.importedFiles) {
      files.add(file);
      if (prov === 'agy') agyFiles.add(file);
      else if (prov === 'opencode') opencodeFiles.add(file);
    }
    dropShadowedZst(files);

    // Codex titles come from session_index.jsonl, not the rollout files — refresh
    // the index from disk first so renames invalidate stale titles even on cached scans.
    await this.codexTitles.ensureLoaded();
    const idxStats = this.codexTitles.stats();
    const codexIndexChanged = !this.lastCodexIndexStats || !sameSource(this.lastCodexIndexStats, idxStats);
    this.lastCodexIndexStats = idxStats;

    const summaries: SessionSummary[] = [];
    const CONCURRENCY = 16;
    const queue = [...files];
    const workers = Array.from({ length: CONCURRENCY }, async () => {
      while (queue.length > 0) {
        const file = queue.shift();
        if (!file) break;
        const provider = opencodeFiles.has(file) ? 'opencode' : agyFiles.has(file) ? 'agy' : undefined;
        const st = await sourceStamp(file, provider);
        if (!st) {
          this.importedFiles.delete(file);
          this.cache.delete(file);
          continue;
        }
        const cached = this.cache.get(file);
        if (!force && cached && sameSource(cached, st)) {
          if (codexIndexChanged && cached.summary.provider === 'codex') {
            const parts = cached.summary.id.split(':');
            const sid = parts.length === 3 ? parts[1] : undefined;
            const official = sid ? await this.codexTitles.get(sid) : undefined;
            if (official) {
              cached.summary.title = official;
              cached.summary.live = Date.now() - st.mtimeMs < 5 * 60 * 1000;
              summaries.push(cached.summary);
              continue;
            }
            // Title may have been removed from the index → fall through and re-summarize.
          } else {
            // Refresh the `live` flag, and pick up Antigravity renames from
            // sibling annotations/<id>.pbtxt without re-projecting the whole DB
            // when only last_user_view_time changed.
            cached.summary.live = Date.now() - st.mtimeMs < 5 * 60 * 1000;
            if (cached.summary.provider === 'agy') {
              const annTitle = await readAgyAnnotationTitle(file);
              if (annTitle && cached.summary.title !== annTitle) {
                cached.summary.title = annTitle;
              }
            }
            summaries.push(cached.summary);
            continue;
          }
        }
        try {
          const summary = await summarizeTraceFile(file, provider, {
            stamp: st,
            titleResolver: this.resolveTitle,
          });
          if (summary) {
            this.cache.set(file, { ...st, summary });
            summaries.push(summary);
          } else {
            this.cache.delete(file);
          }
        } catch {
          this.cache.delete(file);
        }
      }
    });
    await Promise.all(workers);

    // Drop cache entries for files that no longer exist.
    for (const file of [...this.cache.keys()]) {
      if (!files.has(file)) this.cache.delete(file);
    }

    this.summaries = new Map(summaries.map((s) => [s.id, s]));
    this.byPath = new Map(summaries.map((s) => [s.filePath, s]));
    await this.saveCache();
  }

  private resolveTitle = async (provider: TraceProvider, id: string) =>
    provider === 'codex' ? this.codexTitles.get(id) : undefined;

  /** Register a manually imported file/directory immediately. */
  async importPath(inputPath: string): Promise<SessionSummary[]> {
    const files = new Set<string>();
    const agyFiles = new Set<string>();
    const opencodeFiles = new Set<string>();
    const st = await stat(inputPath);
    if (st.isDirectory()) {
      await collectJsonl(inputPath, files, 5);
      await collectOpencodeSessions(inputPath, files, opencodeFiles);
      await collectAgyConversations(inputPath, files, agyFiles, new Set());
      dropShadowedZst(files);
    } else if (isLineTraceName(path.basename(inputPath)) || inputPath.endsWith('.json')) {
      files.add(inputPath);
      if (looksLikeOpencodeSession(inputPath)) opencodeFiles.add(inputPath);
    } else if (inputPath.endsWith('.db')) {
      files.add(inputPath);
      agyFiles.add(inputPath);
    } else {
      throw new Error(
        `Unsupported file type — expected .jsonl / .ndjson / .json / .db${ZSTD_SUPPORTED ? ' / .jsonl.zst' : ''}`,
      );
    }
    if (files.size === 0) throw new Error('No trace files found in that path');
    const out: SessionSummary[] = [];
    for (const file of files) {
      const explicitProvider = agyFiles.has(file)
        ? 'agy'
        : opencodeFiles.has(file)
          ? 'opencode'
          : undefined;
      const fileStat = await sourceStamp(file, explicitProvider);
      if (!fileStat) continue;
      const summary = await summarizeTraceFile(file, explicitProvider, {
        stamp: fileStat,
        titleResolver: this.resolveTitle,
      });
      if (summary) {
        this.importedFiles.set(file, summary.provider);
        this.summaries.set(summary.id, summary);
        this.byPath.set(file, summary);
        this.cache.set(file, { ...fileStat, summary });
        out.push(summary);
      }
    }
    if (out.length === 0) throw new Error('No parseable trace files found in that path');
    await this.saveCache();
    return out;
  }
}

export type { DiscoveredSession };

async function collectJsonl(dir: string, out: Set<string>, maxDepth: number, depth = 0): Promise<void> {
  if (depth > maxDepth) return;
  let entries: import('node:fs').Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return; // missing dir is normal
  }
  for (const entry of entries) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      await collectJsonl(p, out, maxDepth, depth + 1);
    } else if (isLineTraceName(entry.name)) {
      out.add(p);
    }
  }
}

/** `.jsonl` / `.ndjson`, plus their zstd-compressed form (Codex compresses old rollouts in place). */
function isLineTraceName(name: string): boolean {
  if (name.endsWith('.jsonl') || name.endsWith('.ndjson')) return true;
  return ZSTD_SUPPORTED && (name.endsWith('.jsonl.zst') || name.endsWith('.ndjson.zst'));
}

/** Mid-compression both `x.jsonl` and `x.jsonl.zst` exist; keep the plain file. */
function dropShadowedZst(files: Set<string>): void {
  for (const file of files) {
    if (isZstdPath(file) && files.has(file.slice(0, -'.zst'.length))) files.delete(file);
  }
}

/**
 * Antigravity (Desktop App + `agy` CLI) stores one conversation per SQLite DB
 * under `~/.gemini/antigravity/conversations/<uuid>.db` and
 * `~/.gemini/antigravity-cli/conversations/<uuid>.db`. Collect them; the
 * projector decodes steps (SQLite + protobuf) via node:sqlite.
 */
async function collectAgyConversations(
  dir: string,
  out: Set<string>,
  agyFiles: Set<string>,
  seenNames: Set<string>,
): Promise<void> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return; // missing dir is normal
  }
  for (const f of entries) {
    if (!f.isFile() || !f.name.endsWith('.db')) continue;
    // Skip SQLite sidecar files (-wal/-shm have dotted names, not .db).
    // Deduplicate by filename across Desktop and CLI roots (first root wins).
    if (seenNames.has(f.name)) continue;
    seenNames.add(f.name);
    const p = path.join(dir, f.name);
    out.add(p);
    agyFiles.add(p);
  }
}

/**
 * OpenCode stores sessions as `storage/session/<projectHash>/ses_<id>.json`
 * (messages/parts live in sibling `message/` and `part/` trees, resolved by
 * the projector). Collect the session metadata files.
 */
async function collectOpencodeSessions(
  storageDir: string,
  out: Set<string>,
  opencodeFiles: Set<string>,
): Promise<void> {
  const sessionDir = path.join(storageDir, 'session');
  let projects: import('node:fs').Dirent[];
  try {
    projects = await readdir(sessionDir, { withFileTypes: true });
  } catch {
    return; // missing dir is normal
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    let files: import('node:fs').Dirent[];
    try {
      files = await readdir(path.join(sessionDir, project.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const f of files) {
      if (f.isFile() && f.name.startsWith('ses_') && f.name.endsWith('.json')) {
        const p = path.join(sessionDir, project.name, f.name);
        out.add(p);
        opencodeFiles.add(p);
      }
    }
  }
}
