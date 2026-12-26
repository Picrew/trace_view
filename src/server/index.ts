import http from 'node:http';
import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseUrl } from 'node:url';
import type { Server } from 'node:http';
import { Library, defaultDirs } from './scanner.js';
import { RunCache } from './run-cache.js';
import { parseTraceFile, readEventRaw } from '../core/run-builder.js';
import { sameSource, sourceStamp } from '../core/source-stamp.js';
import {
  eventBySeq,
  initSse,
  readBody,
  runSnapshot,
  searchRun,
  sendError,
  sendJson,
  stripForTransport,
} from './api.js';
import { APP_VERSION } from '../version.js';

// Works both in ESM (tsc output: import.meta.url) and in a CJS bundle
// (esbuild for the single-executable build: __dirname).
function thisDir(): string {
  try {
    return path.dirname(fileURLToPath(import.meta.url));
  } catch {
    return typeof __dirname === 'string' ? __dirname : process.cwd();
  }
}
const __dirname = thisDir();

// Web bundle location depends on how the server runs:
//   dev/build (dist/server/index.js)      → ../web       (dist/web)
//   single-file bundle (SEA, this file)   → ../web       (dist/web, exe in dist/)
//   macOS .app (Contents/MacOS/<bin>)     → ../Resources/app/web
const WEB_ROOT_CANDIDATES = [
  path.resolve(__dirname, '../web'),
  path.resolve(__dirname, 'web'),
  path.resolve(__dirname, '../Resources/app/web'),
];
const WEB_ROOT = WEB_ROOT_CANDIDATES.find((p) => existsSync(p)) ?? WEB_ROOT_CANDIDATES[0];

export const DEFAULT_PORT = 7860;

export interface ServerOptions {
  port?: number;
  host?: string;
  claudeDir?: string;
  codexDir?: string;
  opencodeDir?: string;
  piDir?: string;
  agyDir?: string;
  agyDirs?: string[];
  extraDirs?: string[];
  /** Custom launcher for `/api/open` (defaults to execFile with OS opener; injectable for tests). */
  openUrl?: (url: string) => void;
}

export interface TraceReviewServer {
  server: Server;
  port: number;
  library: Library;
  cache: RunCache;
  close(): void;
}


export function createTraceReviewServer(opts: ServerOptions = {}): Promise<TraceReviewServer> {
  const dirs = defaultDirs();
  if (opts.claudeDir) dirs.claudeDir = opts.claudeDir;
  if (opts.codexDir) {
    dirs.codexDir = opts.codexDir;
    dirs.archivedCodexDir = path.join(path.dirname(path.resolve(opts.codexDir)), 'archived_sessions');
  }
  if (opts.opencodeDir) dirs.opencodeDir = opts.opencodeDir;
  if (opts.piDir) dirs.piDir = opts.piDir;
  if (opts.agyDirs && opts.agyDirs.length > 0) {
    dirs.agyDirs = opts.agyDirs;
    dirs.agyDir = opts.agyDirs[0];
  } else if (opts.agyDir) {
    dirs.agyDir = opts.agyDir;
    dirs.agyDirs = [opts.agyDir];
  }
  dirs.extraDirs = opts.extraDirs ?? [];

  const library = new Library(dirs);
  const cache = new RunCache();
  // Actual bound port — only known after listen(); read by /api/open and CSRF checks.
  const portRef = { value: 0 };
  const openUrl = opts.openUrl ?? launchInBrowser;

  const server = http.createServer((req, res) => {
    handleRequest(req, res, { library, cache, portRef, openUrl }).catch((err) => {
      if (!res.headersSent) {
        sendError(res, 500, (err as Error).message || 'Internal error');
      } else {
        try {
          res.end();
        } catch {
          /* ignore */
        }
      }
    });
  });

  return new Promise((resolve, reject) => {
    const listen = (port: number, allowFallback: boolean) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.removeListener('error', onError);
        if (allowFallback && err.code === 'EADDRINUSE') {
          listen(0, false); // fall back to a random free port
        } else {
          reject(err);
        }
      };
      server.once('error', onError);
      server.listen(port, opts.host ?? '127.0.0.1', () => {
        server.removeListener('error', onError);
        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : port;
        portRef.value = actualPort;
        // Initial scan runs in the background; /api/library waits for it.
        void library.loadCache().then(() => library.scan());
        resolve({
          server,
          port: actualPort,
          library,
          cache,
          close() {
            cache.clear();
            server.close();
          },
        });
      });
    };
    listen(opts.port ?? DEFAULT_PORT, opts.port === undefined);
  });
}

interface Ctx {
  library: Library;
  cache: RunCache;
  portRef: { value: number };
  openUrl: (url: string) => void;
}

function launchInBrowser(url: string): void {
  const platform = process.platform;
  const [bin, args] =
    platform === 'darwin'
      ? ['/usr/bin/open', [url]]
      : platform === 'win32'
        ? ['cmd.exe', ['/c', 'start', '', url]]
        : ['xdg-open', [url]];
  execFile(bin, args, () => {
    /* best-effort */
  });
}

function isAllowedLocalOrigin(raw: string, port: number): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:') return false;
    if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') return false;
    // Allow our own bound port and the local Vite dev proxy port (5173).
    return u.port === String(port) || u.port === '5173';
  } catch {
    return false;
  }
}

/**
 * Guard state-mutating POST endpoints against cross-site requests and DNS
 * rebinding: require local Host, reject cross-site Fetch Metadata, and require
 * either a matching local Origin/Referer or the non-simple X-Trace-Review header.
 */
function checkLocalMutation(req: http.IncomingMessage, port: number): string | null {
  const host = String(req.headers.host ?? '');
  const allowedHosts = new Set([
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    '127.0.0.1:5173',
    'localhost:5173',
  ]);
  if (!allowedHosts.has(host)) {
    return 'Refused: untrusted Host header';
  }
  const secFetchSite = req.headers['sec-fetch-site'];
  if (
    typeof secFetchSite === 'string' &&
    secFetchSite !== 'same-origin' &&
    secFetchSite !== 'none'
  ) {
    return 'Refused: cross-site request blocked';
  }
  const origin = req.headers.origin;
  if (typeof origin === 'string') {
    if (!isAllowedLocalOrigin(origin, port)) {
      return 'Refused: untrusted Origin header';
    }
    return null;
  }
  const referer = req.headers.referer;
  if (typeof referer === 'string') {
    if (!isAllowedLocalOrigin(referer, port)) {
      return 'Refused: untrusted Referer header';
    }
    return null;
  }
  if (req.headers['x-trace-review'] === '1') {
    return null;
  }
  return 'Refused: missing Origin or X-Trace-Review header';
}

async function harborRequest(req: http.IncomingMessage): Promise<{ paths?: unknown; ids?: unknown }> {
  const body = await readBody(req);
  try { return JSON.parse(body) ?? {}; } catch { return {}; }
}

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse, ctx: Ctx): Promise<void> {
  const url = parseUrl(req.url ?? '/', true);
  const pathname = decodeURIComponent(url.pathname ?? '/');
  const method = req.method ?? 'GET';

  // --- API ---
  if (pathname === '/api/health' && method === 'GET') {
    return sendJson(res, 200, { ok: true, name: 'trace-review', version: APP_VERSION });
  }

  if (pathname === '/api/library' && method === 'GET') {
    const refresh = url.query.refresh === '1';
    const rebuild = url.query.rebuild === '1';
    const scanning = ctx.library.ensureFresh(30_000, refresh, rebuild);
    if (scanning) await scanning;
    await ctx.library.harbor.ready;
    const sessions = ctx.library.all();
    return sendJson(res, 200, {
      sessions,
      dirs: ctx.library.getDirs(),
      lastScan: ctx.library.lastScan,
    });
  }

  if (pathname === '/api/import/harbor' && method === 'POST') {
    const denied = checkLocalMutation(req, ctx.portRef.value);
    if (denied) return sendError(res, 403, denied);
    const store = ctx.library.harbor;
    // Browser files arrive as streams. Local scripts may pass a batch of paths instead.
    if (typeof url.query.name === 'string') {
      const result = await store.import(url.query.name, req);
      return sendJson(res, 200, { results: [result] });
    }
    const paths = (await harborRequest(req)).paths;
    if (!Array.isArray(paths) || !paths.length || paths.some(p => typeof p !== 'string' || !path.isAbsolute(p))) {
      return sendError(res, 400, 'Expected a non-empty array of absolute file paths in "paths".');
    }
    const results = [];
    for (const file of paths) results.push(await store.import(file));
    return sendJson(res, 200, { results });
  }

  if (pathname === '/api/harbor/remove' && method === 'POST') {
    const denied = checkLocalMutation(req, ctx.portRef.value);
    if (denied) return sendError(res, 403, denied);
    const ids = (await harborRequest(req)).ids;
    if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !id.startsWith('harbor:'))) {
      return sendError(res, 400, 'Expected Harbor session IDs.');
    }
    for (const id of ids) {
      await ctx.library.harbor.remove(id);
      ctx.cache.delete(id);
    }
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/import' && method === 'POST') {
    const denied = checkLocalMutation(req, ctx.portRef.value);
    if (denied) return sendError(res, 403, denied);
    const body = JSON.parse(await readBody(req)) as { path?: string };
    const inputPath = body.path;
    if (!inputPath || typeof inputPath !== 'string') return sendError(res, 400, 'Missing "path"');
    const summary = await ctx.library.importPath(path.resolve(inputPath));
    return sendJson(res, 200, { imported: summary.length, sessions: summary });
  }

  if (pathname === '/api/quit' && method === 'POST') {
    const denied = checkLocalMutation(req, ctx.portRef.value);
    if (denied) return sendError(res, 403, denied);
    // Local-only tool: the web UI's power button (browser tabs; the native
    // app hides it and quits via the menu) calls this to stop the server.
    sendJson(res, 200, { ok: true, bye: true });
    setTimeout(() => process.exit(0), 150);
    return;
  }

  if (pathname === '/api/open' && method === 'POST') {
    const denied = checkLocalMutation(req, ctx.portRef.value);
    if (denied) return sendError(res, 403, denied);
    // Open one of THIS server's URLs in the default browser. Used by the
    // native app shell's "Open in Browser" button. Strictly validated and
    // passed directly to execFile (never interpolated into a shell command).
    const body = JSON.parse(await readBody(req)) as { url?: string };
    let target: URL;
    try {
      target = new URL(String(body.url ?? ''));
    } catch {
      return sendError(res, 400, 'Invalid url');
    }
    const isOwnHost = target.hostname === '127.0.0.1' || target.hostname === 'localhost';
    if (target.protocol !== 'http:' || !isOwnHost || target.port !== String(ctx.portRef.value)) {
      return sendError(res, 400, 'Refused: only this server\'s own URL can be opened');
    }
    sendJson(res, 200, { ok: true });
    ctx.openUrl(target.href);
    return;
  }

  const runMatch = /^\/api\/runs\/([^/]+)(?:\/(events|stream|search|raw|snapshot))?(?:\/([^/]+))?$/.exec(pathname);
  if (runMatch && method === 'GET') {
    const runId = runMatch[1];
    const sub = runMatch[2];
    const arg = runMatch[3];

    const compact = url.query.view === 'compact';
    const entry = await loadRun(ctx, runId);
    if (res.destroyed) return;
    if (!entry) return sendError(res, 404, `Run not found: ${runId} — try refreshing the library`);
    const handle = entry.handle;
    // A sequence number is meaningful only within its source generation.
    // Keep SSE revision negotiation separate: appends advance that cursor
    // without invalidating existing rows.
    const expected = req.headers['x-trace-generation'];
    const conflict = () => sendError(res, 409, 'Trace changed on disk. Reload this session to see the latest version.');
    if (expected && expected !== handle.generation) return conflict();
    const stillCurrent = async () => {
      if (!expected || handle.virtualRaw) return !expected || expected === handle.generation;
      const stamp = await sourceStamp(handle.filePath, handle.adapter.id);
      if (!stamp) return false;
      if (!sameSource(stamp, handle.diskStamp) && entry.watcher.subscriberCount) {
        await entry.watcher.syncNow(stamp);
      }
      return expected === handle.generation && sameSource(stamp, handle.diskStamp);
    };

    if (!sub) {
      return sendJson(res, 200, {
        run: handle.parsed.run,
        spans: handle.parsed.spans,
        fileChanges: handle.parsed.fileChanges,
      });
    }
    if (sub === 'snapshot') return sendJson(res, 200, runSnapshot(handle, compact));
    if (sub === 'events' && arg) {
      const event = eventBySeq(handle, arg);
      if (!event) return sendError(res, 404, 'Event not found');
      return sendJson(res, 200, stripForTransport(event));
    }
    if (sub === 'events') {
      return sendJson(res, 200, { events: handle.parsed.events.map(stripForTransport) });
    }
    if (sub === 'raw' && arg) {
      const event = eventBySeq(handle, arg);
      if (!event) return sendError(res, 404, 'Event not found');
      const raw = await readEventRaw(handle, event);
      if (!await stillCurrent()) return conflict();
      return sendJson(res, 200, { event: stripForTransport(event), raw });
    }
    if (sub === 'search') {
      const q = String(url.query.q ?? '');
      const limit = Math.max(1, Math.min(500, Math.floor(Number(url.query.limit)) || 200));
      const after = Number(url.query.after);
      // Don't return results for live events still in transit to the reader.
      const until = Number(url.query.until);
      const end = handle.parsed.events.at(-1)?.seq ?? -1;
      const through = Number.isSafeInteger(until) ? Math.min(end, until) : end;
      const result = await searchRun(handle, q, limit, Number.isSafeInteger(after) ? after : -1, through);
      if (!await stillCurrent()) return conflict();
      return sendJson(res, 200, { query: q, through: result.truncated ? result.matches.at(-1)!.seq : through, ...result });
    }
    if (sub === 'stream') {
      if (handle.adapter.id === 'harbor') return sendError(res, 400, 'Offline rollouts have no live stream.');
      initSse(res);
      entry.watcher.addClient(res, compact);
      // EventSource automatically sends the last delivered id on reconnect.
      // A cursor alone cannot recover resets or edits to existing requests.
      const revision = req.headers['last-event-id'] ?? url.query.revision;
      if (revision !== undefined) {
        if (revision !== handle.revision) entry.watcher.sendSnapshot(res);
      } else {
        // Cursor-only clients still receive append deltas.
        const cursor = Number(url.query.cursor);
        if (Number.isInteger(cursor) && cursor >= 0) {
          const fresh = handle.parsed.events.filter((e) => e.seq > cursor);
          if (fresh.length) entry.watcher.sendDelta(res, fresh);
        }
      }
      return; // keep connection open
    }
  }

  // --- Static web app ---
  if (method === 'GET' && !pathname.startsWith('/api/')) {
    return serveStatic(pathname, res);
  }

  sendError(res, 404, 'Not found');
}

async function loadRun(ctx: Ctx, runId: string) {
  if (runId.startsWith('harbor:')) await ctx.library.harbor.ready;
  if (ctx.library.lastScan === 0 && !ctx.library.get(runId)) {
    await ctx.library.waitInitialScan();
  }
  const summary = ctx.library.get(runId);
  const stamp = summary && await sourceStamp(summary.filePath, summary.provider);
  if (!summary || !stamp) {
    ctx.cache.delete(runId);
    return null;
  }

  let entry = ctx.cache.get(runId);
  if (entry && entry.handle.filePath !== summary.filePath) {
    ctx.cache.delete(runId);
    entry = undefined;
  }
  if (!entry || !sameSource(stamp, entry.handle.diskStamp)) {
    if (entry?.watcher.subscriberCount) {
      await entry.watcher.syncNow(stamp);
    } else {
      ctx.cache.delete(runId);
      entry = await ctx.cache.load(runId, () => parseTraceFile(summary.filePath, { provider: summary.provider, stamp }));
    }
  }

  // Keep official index / annotation titles through future live rebuilds.
  const { handle } = entry;
  if ((summary.provider === 'codex' || summary.provider === 'agy') && summary.title !== handle.parsed.run.fileName) {
    handle.state.meta.title = summary.title;
    handle.parsed.run.title = summary.title;
  }
  return entry;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
};

async function serveStatic(pathname: string, res: http.ServerResponse): Promise<void> {
  let rel = pathname === '/' ? '/index.html' : pathname;
  // Prevent path traversal.
  const resolved = path.resolve(WEB_ROOT, `.${rel}`);
  if (!resolved.startsWith(WEB_ROOT + path.sep) && resolved !== WEB_ROOT) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  try {
    const st = await stat(resolved);
    if (st.isDirectory()) {
      rel = '/index.html';
    }
  } catch {
    // SPA-ish fallback for unknown routes.
    rel = '/index.html';
  }
  try {
    const content = await readFile(path.resolve(WEB_ROOT, `.${rel}`));
    const ext = path.extname(rel);
    res.writeHead(200, {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      'Cache-Control': rel.startsWith('/assets/') ? 'public, max-age=86400' : 'no-store',
    });
    res.end(content);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(
      'trace-review web bundle not found.\n' +
        'This server only serves the API until the frontend is built.\n' +
        'Run `npm run build` (or use `npm run dev` for the vite dev server).',
    );
  }
}
