import { describe, expect, it } from 'vitest';
import { appendFile, copyFile, cp, mkdir, mkdtemp, readFile, rename, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { setTimeout as sleep } from 'node:timers/promises';
import { createTraceReviewServer } from '../src/server/index.js';
import { parseTraceFile, summarizeTraceFile } from '../src/core/run-builder.js';
import { CodexTitleIndex } from '../src/server/codex-index.js';
import { Library } from '../src/server/scanner.js';
import { ZSTD_SUPPORTED } from '../src/core/reader.js';
import { searchRun } from '../src/server/api.js';
import { ClaudeAdapter } from '../src/core/adapters/claude.js';
import { defaultParseCtx } from '../src/core/adapter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => path.join(__dirname, 'fixtures', name);
const jsonl = (...rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const userLine = (content: string) => jsonl({ role: 'user', content });
const at = (ms: number) => new Date(Date.UTC(2026, 0, 1) + ms).toISOString();

async function waitUntil(fn: () => boolean | Promise<boolean>, label: string, timeout = 4000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await sleep(50);
  }
  throw new Error(`waitUntil timeout: ${label}`);
}

describe('P0: local API security and safe PR links', () => {
  it('guards /api/open, /api/import, and /api/quit with Origin/Host checks and uses openUrl safely', async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'trace-review-sec-'));
    const prevHome = process.env.HOME;
    process.env.HOME = tmp;
    const opened: string[] = [];
    const srv = await createTraceReviewServer({
      port: 0,
      claudeDir: path.join(tmp, 'none'),
      codexDir: path.join(tmp, 'none'),
      opencodeDir: path.join(tmp, 'none'),
      piDir: path.join(tmp, 'none'),
      agyDirs: [path.join(tmp, 'none')],
      openUrl: (u) => opened.push(u),
    });
    const origin = `http://127.0.0.1:${srv.port}`;
    try {
      // Cross-origin Origin → 403, no launch
      const evil = await fetch(`${origin}/api/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: JSON.stringify({ url: `${origin}/#run=test` }),
      });
      expect(evil.status).toBe(403);
      expect(opened).toEqual([]);

      // Null origin (sandboxed iframe) → 403
      const nullOrigin = await fetch(`${origin}/api/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'null' },
        body: JSON.stringify({ url: `${origin}/` }),
      });
      expect(nullOrigin.status).toBe(403);
      expect(opened).toEqual([]);

      // Missing Origin AND missing X-Trace-Review → 403
      const noHdr = await fetch(`${origin}/api/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: `${origin}/` }),
      });
      expect(noHdr.status).toBe(403);
      expect(opened).toEqual([]);

      // Cross-site Fetch Metadata → 403 even with custom header
      const crossSite = await fetch(`${origin}/api/quit`, {
        method: 'POST',
        headers: { 'X-Trace-Review': '1', 'Sec-Fetch-Site': 'cross-site' },
      });
      expect(crossSite.status).toBe(403);

      // Foreign /api/import → 403
      const extPath = path.join(tmp, 'ext.jsonl');
      await writeFile(extPath, userLine('hello'));
      const badImport = await fetch(`${origin}/api/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: JSON.stringify({ path: extPath }),
      });
      expect(badImport.status).toBe(403);

      // Same-origin /api/open passes exact single URL to openUrl (no shell interpolation)
      const targetUrl = `${origin}/#run=codex%3A123%24(whoami)`;
      const ok = await fetch(`${origin}/api/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify({ url: targetUrl }),
      });
      expect(ok.status).toBe(200);
      expect(opened).toEqual([targetUrl]);

      // Wrong port / external host still rejected with 400
      const wrongTarget = await fetch(`${origin}/api/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify({ url: 'https://example.com/' }),
      });
      expect(wrongTarget.status).toBe(400);
      expect(opened).toHaveLength(1);
    } finally {
      srv.close();
      srv.server.closeAllConnections();
      process.env.HOME = prevHome;
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('filters non-HTTP(S) PR links in ClaudeAdapter', () => {
    const adapter = new ClaudeAdapter();
    const state = adapter.createState();
    const ctx = defaultParseCtx(0);
    adapter.parseLine({ type: 'pr-link', prNumber: 1, prUrl: 'javascript:alert(1)' }, { offset: 0, length: 0 }, state, ctx);
    adapter.parseLine({ type: 'pr-link', prNumber: 2, prUrl: 'file:///etc/passwd' }, { offset: 0, length: 0 }, state, ctx);
    adapter.parseLine({ type: 'pr-link', prNumber: 3, prUrl: 'https://github.com/org/repo/pull/3' }, { offset: 0, length: 0 }, state, ctx);
    expect(state.meta.prLinks).toEqual([{ label: 'PR #3', url: 'https://github.com/org/repo/pull/3' }]);
  });
});

describe('P1: imports, cache freshness, live tail lifecycle, and consistency', () => {
  it('persists manual imports (JSONL and agy DB) across refreshes and supports cold-start deep links', async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'trace-review-imp-'));
    const prevHome = process.env.HOME;
    process.env.HOME = tmp;
    const scanDir = path.join(tmp, 'scan');
    await mkdir(scanDir);
    const seedFile = path.join(scanDir, 'seed.jsonl');
    await writeFile(seedFile, userLine('seed'));
    const seedSummary = await summarizeTraceFile(seedFile);

    const srv = await createTraceReviewServer({
      port: 0,
      claudeDir: path.join(tmp, 'none'),
      codexDir: path.join(tmp, 'none'),
      opencodeDir: path.join(tmp, 'none'),
      piDir: path.join(tmp, 'none'),
      agyDirs: [path.join(tmp, 'none')],
      extraDirs: [scanDir],
    });
    const base = `http://127.0.0.1:${srv.port}`;
    try {
      // Cold-start deep link BEFORE calling /api/library must wait for initial scan and succeed.
      const deepRes = await fetch(`${base}/api/runs/${encodeURIComponent(seedSummary!.id)}`);
      expect(deepRes.status).toBe(200);

      // Import external JSONL and external Antigravity .db outside scanDir.
      const extJsonl = path.join(tmp, 'external.jsonl');
      const extDb = path.join(tmp, 'external-agy.db');
      await writeFile(extJsonl, userLine('external jsonl'));
      await copyFile(fixture('agy-conversation.db'), extDb);

      const storage = path.join(tmp, 'external', 'storage');
      await cp(fixture('opencode-storage'), storage, { recursive: true });
      for (const p of [extJsonl, extDb, storage]) {
        const res = await fetch(`${base}/api/import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: base },
          body: JSON.stringify({ path: p }),
        });
        expect(res.status).toBe(200);
      }

      const afterRefresh = (await (await fetch(`${base}/api/library?refresh=1`)).json()) as {
        sessions: { filePath: string }[];
      };
      const paths = new Set(afterRefresh.sessions.map((s) => s.filePath));
      expect(paths.has(extJsonl)).toBe(true);
      expect(paths.has(extDb)).toBe(true);
      const session = path.join(storage, 'session/projhash1/ses_test0001.json');
      expect(paths.has(session)).toBe(true);
      const restarted = new Library(srv.library.getDirs());
      await restarted.loadCache();
      await restarted.scan();
      expect(restarted.findByPath(session)?.provider).toBe('opencode');
      expect(restarted.findByPath(extJsonl)).toBeDefined();
    } finally {
      srv.close();
      srv.server.closeAllConnections();
      process.env.HOME = prevHome;
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('handles reconnect after idle stop, UTF-8 split partial lines, same-size rewrites, OpenCode virtualRaw, and Codex token_count live updates', async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'trace-review-live-'));
    const prevHome = process.env.HOME;
    process.env.HOME = tmp;
    const dir = path.join(tmp, 'jsonl');
    const ocDir = path.join(tmp, 'storage');
    await mkdir(dir);
    await cp(fixture('opencode-storage'), ocDir, { recursive: true });

    const fLive = path.join(dir, 'live.jsonl');
    const fHalfUtf8 = path.join(dir, 'half-utf8.jsonl');
    const fRewrite = path.join(dir, 'rewrite.jsonl');
    const fOld = path.join(dir, 'old.jsonl');
    const fCodex = path.join(dir, 'codex-live.jsonl');

    await writeFile(fLive, userLine('one'));
    // Split a multi-byte Chinese character ("中" = e4 b8 ad) right across EOF!
    const secondBuf = Buffer.from(userLine('你好中文测试'), 'utf8');
    const splitAt = secondBuf.indexOf(0xe4) + 1;
    await writeFile(fHalfUtf8, Buffer.concat([Buffer.from(userLine('first'), 'utf8'), secondBuf.subarray(0, splitAt)]));
    await writeFile(fRewrite, userLine('alpha'));
    await writeFile(fOld, userLine('old-1'));
    await utimes(fOld, new Date(1000), new Date(1000));
    await writeFile(
      fCodex,
      jsonl(
        { timestamp: at(0), type: 'turn_context', payload: { turn_id: 't1', model: 'gpt-test' } },
        { timestamp: at(1000), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ text: 'ok' }] } },
      ),
    );

    const srv = await createTraceReviewServer({
      port: 0,
      claudeDir: path.join(tmp, 'none'),
      codexDir: path.join(tmp, 'none'),
      opencodeDir: ocDir,
      piDir: path.join(tmp, 'none'),
      agyDirs: [path.join(tmp, 'none')],
      extraDirs: [dir],
    });
    const base = `http://127.0.0.1:${srv.port}/api/`;
    const get = async (p: string) => {
      const r = await fetch(base + p);
      if (!r.ok) throw new Error(`${p} -> ${r.status}`);
      return r.json() as Promise<any>;
    };
    const readers = new Set<ReadableStreamDefaultReader<Uint8Array>>();
    const openSse = async (runId: string, cursor: number, lastId?: string) => {
      const res = await fetch(`${base}runs/${encodeURIComponent(runId)}/stream?cursor=${cursor}`, {
        headers: lastId ? { 'Last-Event-ID': lastId } : {},
      });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      readers.add(reader);
      const dec = new TextDecoder();
      const state = { text: '', close: async () => {} };
      (async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          state.text += dec.decode(value, { stream: true });
        }
      })().catch(() => {});
      state.close = async () => {
        await reader.cancel().catch(() => {});
        readers.delete(reader);
      };
      await waitUntil(() => state.text.length > 0, 'sse connect');
      return state;
    };

    try {
      const { sessions } = await get('library');
      const idFor = (p: string) => sessions.find((s: any) => s.filePath === p).id as string;
      const ocId = sessions.find((s: any) => s.provider === 'opencode').id as string;

      // 1. Idle JSONL updated on disk → detail refreshes immediately
      const oldId = idFor(fOld);
      expect((await get(`runs/${encodeURIComponent(oldId)}/events`)).events).toHaveLength(1);
      await appendFile(fOld, userLine('old-2'));
      await get('library?refresh=1');
      expect((await get(`runs/${encodeURIComponent(oldId)}/events`)).events).toHaveLength(2);

      // 2. Reconnect after last SSE subscriber leaves still tracks new events
      const liveId = idFor(fLive);
      const s1 = await openSse(liveId, 0);
      await appendFile(fLive, userLine('two'));
      await waitUntil(() => s1.text.includes('two'), 'first batch');
      await s1.close();
      await waitUntil(() => !srv.cache.get(liveId)?.watcher?.subscriberCount, 'idle release');
      const previous = (await get(`runs/${encodeURIComponent(liveId)}/snapshot`)).revision;
      await appendFile(fLive, userLine('offline'));
      const resumed = await openSse(liveId, 1, previous);
      await waitUntil(() => resumed.text.includes('offline'), 'missed events replayed');
      await resumed.close();
      const reset = JSON.parse(resumed.text.split('data: ')[1]);
      expect(reset.type).toBe('reset');
      expect(reset.revision).not.toBe(previous);
      expect(reset.events.map((e: { text: string }) => e.text)).toEqual(['one', 'two', 'offline']);
      const s2 = await openSse(liveId, 2);
      await appendFile(fLive, userLine('three'));
      await waitUntil(() => s2.text.includes('three'), 'reconnect batch');
      await s2.close();

      // 3. Partial UTF-8 trailing line finishes cleanly without emitting unknown
      const halfId = idFor(fHalfUtf8);
      const sHalf = await openSse(halfId, 0);
      await appendFile(fHalfUtf8, Buffer.concat([secondBuf.subarray(splitAt), Buffer.from(userLine('third'), 'utf8')]));
      await waitUntil(() => sHalf.text.includes('third'), 'utf8 tail');
      await sHalf.close();
      const halfEvents = (await get(`runs/${encodeURIComponent(halfId)}/events`)).events;
      const fullHalf = (await parseTraceFile(fHalfUtf8)).parsed.events;
      expect(halfEvents.map((e: any) => e.text ?? e.kind)).toEqual(['first', '你好中文测试', 'third']);
      expect(halfEvents.map((e: any) => e.text ?? e.kind)).toEqual(fullHalf.map((e: any) => e.text ?? e.kind));

      // 4. Same-size in-place rewrite triggers reset
      const rwId = idFor(fRewrite);
      const sRw = await openSse(rwId, 0);
      await sleep(30);
      await writeFile(fRewrite, userLine('omega')); // exact same byte length as 'alpha'
      await waitUntil(() => sRw.text.includes('"reset"'), 'same-size rewrite reset');
      const runPath = `runs/${encodeURIComponent(rwId)}`;
      expect((await get(runPath + '/events')).events[0].text).toBe('omega');
      const replacement = path.join(dir, 'replacement');
      await writeFile(replacement, userLine('delta') + userLine('extra'));
      await rename(replacement, fRewrite);
      expect((await get(runPath + '/events')).events[0].text).toBe('delta');
      expect((await get(runPath + '/raw/e0')).raw.content).toBe('delta');
      await writeFile(fRewrite, userLine('gamma') + userLine('in place and longer'));
      expect((await get(runPath + '/events')).events[0].text).toBe('gamma');
      await sRw.close();
      await unlink(fRewrite);
      await get('library?refresh=1');
      expect((await fetch(base + runPath + '/events')).status).toBe(404);
      expect((await fetch(base + runPath + '/raw/e0')).status).toBe(404);

      // 5. OpenCode re-projection keeps events and virtualRaw in sync
      const sOc = await openSse(ocId, -1);
      const partPath = path.join(ocDir, 'part/msg_u1/prt_001.json');
      const origPart = JSON.parse(await readFile(partPath, 'utf8'));
      const newText = origPart.text.replace('bug', 'fix');
      await writeFile(partPath, JSON.stringify({ ...origPart, text: newText }));
      // Do not touch session metadata. The part itself must invalidate the projection.
      await waitUntil(() => sOc.text.includes('"reset"'), 'opencode reset');
      await sOc.close();
      const ocUser = (await get(`runs/${encodeURIComponent(ocId)}/events`)).events.find((e: any) => e.kind === 'user_message');
      expect(ocUser.text).toBe(newText);
      const ocRaw = await get(`runs/${encodeURIComponent(ocId)}/raw/${ocUser.id}`);
      expect(ocRaw.raw.parts[0].text).toBe(newText);

      // 6. Codex metadata-only token_count append broadcasts usage & updatedEvents
      const codexId = idFor(fCodex);
      const sCodex = await openSse(codexId, 1);
      const u = { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10, total_tokens: 110 };
      await appendFile(
        fCodex,
        jsonl({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: u, last_token_usage: u } } }),
      );
      await waitUntil(() => sCodex.text.includes('"totalTokens":110'), 'codex usage batch');
      expect(sCodex.text).toContain('"updatedEvents"');
      await appendFile(fCodex, jsonl({
        timestamp: at(2400), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ text: 'done' }] },
      }));
      await waitUntil(() => sCodex.text.includes('done'), 'codex duration batch');
      const last = sCodex.text.split('data: ').at(-1)!;
      expect(JSON.parse(last).updatedEvents).toMatchObject([{ kind: 'turn_boundary', durationMs: 2400 }]);
      await sCodex.close();
    } finally {
      await Promise.all([...readers].map((r) => r.cancel().catch(() => {})));
      srv.close();
      srv.server.closeAllConnections();
      process.env.HOME = prevHome;
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe('P1/P2: Codex tokens, timeline spans, full-content search, ID parity, and CodexTitleIndex', () => {
  it('computes Codex multi-call turn usage without double-counting cached input and keeps model spans free of idle gaps', async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'trace-review-acc-'));
    try {
      const f = path.join(tmp, 'codex-acc.jsonl');
      await writeFile(
        f,
        jsonl(
          { timestamp: at(0), type: 'turn_context', payload: { turn_id: 't1', model: 'gpt-6' } },
          { timestamp: at(500), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ text: 'step1' }] } },
          {
            timestamp: at(600),
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: {
                last_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10, total_tokens: 110 },
                total_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10, total_tokens: 110 },
              },
            },
          },
          { timestamp: at(1000), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ text: 'step2' }] } },
          {
            timestamp: at(1000),
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: {
                last_token_usage: { input_tokens: 150, cached_input_tokens: 80, output_tokens: 20, total_tokens: 170 },
                total_token_usage: { input_tokens: 250, cached_input_tokens: 120, output_tokens: 30, total_tokens: 280 },
              },
            },
          },
          // Duplicate heartbeat with identical total_token_usage must stay idempotent
          {
            timestamp: at(1000),
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: {
                last_token_usage: { input_tokens: 150, cached_input_tokens: 80, output_tokens: 20, total_tokens: 170 },
                total_token_usage: { input_tokens: 250, cached_input_tokens: 120, output_tokens: 30, total_tokens: 280 },
              },
            },
          },
          // 1 hour idle gap before turn 2
          { timestamp: at(3_600_000), type: 'turn_context', payload: { turn_id: 't2', model: 'gpt-6' } },
          { timestamp: at(3_601_000), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ text: 'done' }] } },
          {
            timestamp: at(3_601_000),
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: {
                last_token_usage: { input_tokens: 300, cached_input_tokens: 200, output_tokens: 40, total_tokens: 340 },
                total_token_usage: { input_tokens: 550, cached_input_tokens: 320, output_tokens: 70, total_tokens: 620 },
              },
            },
          },
        ),
      );
      const { parsed } = await parseTraceFile(f);
      const boundaries = parsed.events.filter((e) => e.kind === 'turn_boundary');
      expect(boundaries).toHaveLength(2);
      expect(boundaries[0]!.usage).toEqual({ inputTokens: 250, outputTokens: 30, cachedInputTokens: 120 });
      expect(boundaries[1]!.usage).toEqual({ inputTokens: 300, outputTokens: 40, cachedInputTokens: 200 });

      // Model timeline spans must equal 1000ms each, NOT 3,600,000ms!
      const s0 = parsed.spans.find((s) => s.eventId === boundaries[0]!.id)!;
      const s1 = parsed.spans.find((s) => s.eventId === boundaries[1]!.id)!;
      expect(s0.endMs - s0.startMs).toBe(1000);
      expect(s1.endMs - s1.startMs).toBe(1000);
      expect(parsed.run.stats.modelTimeMs).toBe(2000);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('searches full tool arguments and truncated tool outputs (plain and .zst)', async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'trace-review-search-'));
    try {
      const content = jsonl(
        {
          type: 'response_item',
          payload: {
            type: 'function_call',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: 'build', note: 'x'.repeat(2600) + 'deep_arg_needle' }),
            call_id: 'c1',
          },
        },
        {
          type: 'response_item',
          payload: {
            type: 'function_call_output',
            output: 'a'.repeat(7000) + 'deep_tail_error_needle',
            call_id: 'c1',
          },
        },
      );
      const plain = path.join(tmp, 'long.jsonl');
      await writeFile(plain, content);
      const hPlain = await parseTraceFile(plain);
      const rArg = await searchRun(hPlain, 'deep_arg_needle');
      expect(rArg.matches).toHaveLength(1);
      expect(rArg.matches[0]!.kind).toBe('tool_call');

      const rTail = await searchRun(hPlain, 'deep_tail_error_needle');
      expect(rTail.matches).toHaveLength(1);
      expect(rTail.matches[0]!.kind).toBe('tool_result');
      expect(rTail.matches[0]!.matchedInRaw).toBe(true);

      if (ZSTD_SUPPORTED) {
        const zst = path.join(tmp, 'long.jsonl.zst');
        await writeFile(zst, zlib.zstdCompressSync(Buffer.from(content, 'utf8')));
        const hZst = await parseTraceFile(zst);
        const rZst = await searchRun(hZst, 'deep_tail_error_needle');
        expect(rZst.matches).toHaveLength(1);
        expect(rZst.matches[0]!.matchedInRaw).toBe(true);
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('keeps summary and full-parse IDs identical for pi and legacy Codex v0, and handles concurrent CodexTitleIndex reads + renames', async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'trace-review-ids-'));
    const prevHome = process.env.HOME;
    process.env.HOME = tmp;
    try {
      const piFile = path.join(tmp, 'pi.jsonl');
      await copyFile(fixture('pi-sample.jsonl'), piFile);
      const piSum = await summarizeTraceFile(piFile);
      const piFull = (await parseTraceFile(piFile)).parsed.run;
      expect(piSum!.id).toBe(piFull.id);

      const legacyFile = path.join(tmp, 'legacy.jsonl');
      await writeFile(
        legacyFile,
        jsonl(
          { id: 'v0-sess', timestamp: at(0), instructions: 'legacy prompt' },
          { type: 'message', role: 'user', content: [{ text: 'hello' }] },
        ),
      );
      const legSum = await summarizeTraceFile(legacyFile);
      const legFull = (await parseTraceFile(legacyFile)).parsed.run;
      expect(legSum!.id).toBe(legFull.id);

      // Concurrent CodexTitleIndex reads
      const codexRoot = path.join(tmp, '.codex');
      const sessionsDir = path.join(codexRoot, 'sessions');
      await mkdir(sessionsDir, { recursive: true });
      const idxPath = path.join(codexRoot, 'session_index.jsonl');
      await writeFile(idxPath, jsonl({ id: 'sess-c1', thread_name: 'Initial Title' }));

      const idx = new CodexTitleIndex(idxPath);
      const concurrent = await Promise.all(Array.from({ length: 8 }, () => idx.get('sess-c1')));
      expect(concurrent).toEqual(Array(8).fill('Initial Title'));

      // Non-forced Library.scan picks up renames in session_index.jsonl without force rebuild
      const rollout = path.join(sessionsDir, 'rollout-1.jsonl');
      await writeFile(
        rollout,
        jsonl(
          { timestamp: at(0), type: 'session_meta', payload: { id: 'sess-c1', cwd: '/tmp/proj' } },
          { timestamp: at(1000), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] } },
        ),
      );
      const lib = new Library({
        claudeDir: path.join(tmp, 'none'),
        codexDir: sessionsDir,
        archivedCodexDir: path.join(tmp, 'none'),
        opencodeDir: path.join(tmp, 'none'),
        piDir: path.join(tmp, 'none'),
        agyDirs: [path.join(tmp, 'none')],
        extraDirs: [],
      });
      await lib.scan(false);
      expect(lib.all()[0]!.title).toBe('Initial Title');

      await sleep(20);
      await appendFile(idxPath, jsonl({ id: 'sess-c1', thread_name: 'Renamed Title' }));
      await lib.scan(false);
      expect(lib.all()[0]!.title).toBe('Renamed Title');
    } finally {
      process.env.HOME = prevHome;
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
