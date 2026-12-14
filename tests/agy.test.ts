import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Buffer } from 'node:buffer';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { AgyAdapter } from '../src/core/adapters/agy.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
import {
  looksLikeAgyConversation,
  parsePbtxtTitle,
  projectAgyConversation,
  statAgyDb,
} from '../src/core/agy-projector.js';
import {
  parseTraceFile,
  readEventRaw,
  summarizeTraceFile,
} from '../src/core/run-builder.js';
import { Library } from '../src/server/scanner.js';
import type { TraceEvent } from '../src/core/schema.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(__dirname, 'fixtures', 'agy-conversation.db');

describe('AgyAdapter', () => {
  const adapter = new AgyAdapter();

  it('detects agy virtual lines', () => {
    expect(adapter.detect([{ type: 'agy_session' }, { type: 'agy_step' }])).toBe(true);
    expect(adapter.detect([{ type: 'message', message: { role: 'user' } }])).toBe(false);
  });

  it('recognizes both Desktop and CLI conversation paths', () => {
    expect(
      looksLikeAgyConversation(
        '/Users/x/.gemini/antigravity/conversations/083b498a-993b-4506-903c-286ec160fe4a.db',
      ),
    ).toBe(true);
    expect(
      looksLikeAgyConversation(
        '/Users/x/.gemini/antigravity-cli/conversations/07b79dea-af56-4b7a-b3b2-64c4b95b2dcb.db',
      ),
    ).toBe(true);
    expect(looksLikeAgyConversation('/Users/x/.codex/sessions/2026/11/27/x.jsonl')).toBe(false);
  });

  it('parses official titles from protobuf-text annotations', () => {
    expect(
      parsePbtxtTitle(
        'title:"[任务构建]-整理管线" last_user_view_time:{seconds:1796880809 nanos:0}',
      ),
    ).toBe('[任务构建]-整理管线');
    expect(parsePbtxtTitle('title:"say \\"hi\\" \\\\ ok"')).toBe('say "hi" \\ ok');
    expect(parsePbtxtTitle('title:"\\344\\270\\255\\346\\226\\207"')).toBe('中文');
    expect(parsePbtxtTitle('last_user_view_time:{seconds:1796493587}')).toBeUndefined();
  });

  it('projects the fixture with byte-accurate offsets', async () => {
    const projection = await projectAgyConversation(FIXTURE);
    expect(projection.skippedSteps).toBe(0);
    expect(projection.lines).toHaveLength(8); // session + 7 steps
    for (let i = 1; i < projection.lines.length; i++) {
      expect(projection.lines[i]!.offset).toBe(
        projection.lines[i - 1]!.offset + projection.lines[i - 1]!.length + 1,
      );
    }
    for (const line of projection.lines) {
      const sliced = Buffer.from(projection.text, 'utf8')
        .subarray(line.offset, line.offset + line.length)
        .toString('utf8');
      expect(sliced).toBe(line.text);
    }
    const session = JSON.parse(projection.lines[0]!.text);
    expect(session.type).toBe('agy_session');
    expect(session.cwd).toBe('/Users/demo/proj');
    expect(session.cascadeId).toBe('0e150c23-4804-4a34-b9c2-aab6cf59ab6b');
  });
});

describe('Agy end-to-end (parseTraceFile)', () => {
  it('summarizes the conversation', async () => {
    const summary = await summarizeTraceFile(FIXTURE, 'agy');
    expect(summary?.provider).toBe('agy');
    expect(summary?.title).toBe('列出这个目录里的所有测试文件');
    expect(summary?.project).toBe('proj');
    expect(summary?.models).toContain('Gemini 4 Neon (XHigh)');
  });

  it('parses steps into the unified schema', async () => {
    const handle = await parseTraceFile(FIXTURE, { provider: 'agy' });
    const events = handle.parsed.events;
    expect(events.map((e) => e.kind)).toEqual([
      'user_message', // step 0
      'turn_boundary', // step 1 gen 0
      'reasoning',
      'tool_call', // call_1 run_command
      'tool_call', // call_2 read_file
      'tool_result', // step 2 → call_1
      'tool_result', // step 3 → call_2 (error)
      'synthetic_message', // step 4 reminder
      'turn_boundary', // step 5 gen 1
      'assistant_message',
      'compaction', // step 6 session summary
    ]);

    const run = handle.parsed.run;
    // usage: gen0 (in 100 / out 20) + gen1 (in 90 / out 30)
    expect(run.usage.inputTokens).toBe(190);
    expect(run.usage.outputTokens).toBe(50);
    expect(run.usage.reasoningTokens).toBe(200);
    expect(run.usage.totalTokens).toBe(240);
    expect(run.usage.modelRequests).toBe(2);
    expect(run.stats.requests).toBe(2);
    expect(run.stats.toolCalls).toBe(2);
    expect(run.stats.toolResults).toBe(2);
    expect(run.cwd).toBe('/Users/demo/proj');
    expect(run.title).toBe('列出这个目录里的所有测试文件');

    // user message carries the attachment image
    const user = events[0] as Extract<TraceEvent, { kind: 'user_message' }>;
    expect(user.hasImages).toBe(true);

    // tool calls pair with results by callId
    const calls = events.filter((e) => e.kind === 'tool_call') as Extract<
      TraceEvent,
      { kind: 'tool_call' }
    >[];
    expect(calls[0]!.callId).toBe('call_1');
    expect(calls[0]!.toolName).toBe('run_command');
    expect(calls[0]!.toolCategory).toBe('bash');
    expect(calls[0]!.summary).toContain('find . -name');
    const results = events.filter((e) => e.kind === 'tool_result') as Extract<
      TraceEvent,
      { kind: 'tool_result' }
    >[];
    expect(results[0]!.callId).toBe('call_1');
    expect(results[0]!.stdout).toBe('a.test.ts\nb.test.ts');
    expect(results[0]!.resultKind).toBe('bash');
    expect(results[0]!.isError).toBe(false);
    expect(results[1]!.callId).toBe('call_2');
    expect(results[1]!.isError).toBe(true);
    expect(results[1]!.resultKind).toBe('error');
    expect(results[1]!.output).toContain('cannot read file');

    // reminder arrives as an injected synthetic message
    const reminder = events.find(
      (e) => e.kind === 'synthetic_message',
    ) as Extract<TraceEvent, { kind: 'synthetic_message' }>;
    expect(reminder.text).toBe('Reminder: work efficiently.');

    // session summary step becomes a compaction
    const compaction = events.find(
      (e) => e.kind === 'compaction',
    ) as Extract<TraceEvent, { kind: 'compaction' }>;
    expect(compaction.text).toContain('User asked to list test files.');

    // turn durations pair boundary → last event of the request
    const boundaries = events.filter((e) => e.kind === 'turn_boundary');
    expect(boundaries).toHaveLength(2);
    if (boundaries[0]!.timestampMs !== undefined) {
      expect(boundaries[0]!.durationMs).toBeGreaterThan(0);
    }

    // Raw JSON round-trip slices the virtual stream.
    const raw = (await readEventRaw(handle, calls[0]!)) as any;
    expect(raw.type).toBe('agy_step');
    expect(raw.toolCalls[0].callId).toBe('call_1');
  });
});

// ---------------------------------------------------------------------------
// Minimal protobuf encoder for synthetic Desktop / Subagent SQLite DB tests.
// ---------------------------------------------------------------------------

function pbVarint(n: number | bigint): Buffer {
  let v = BigInt(n);
  const out: number[] = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    out.push(b);
  } while (v > 0n);
  return Buffer.from(out);
}

function pbTag(field: number, wireType: number): Buffer {
  return pbVarint((BigInt(field) << 3n) | BigInt(wireType));
}

function pbNum(field: number, value: number): Buffer {
  return Buffer.concat([pbTag(field, 0), pbVarint(value)]);
}

function pbBytes(field: number, data: Buffer | string): Buffer {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  return Buffer.concat([pbTag(field, 2), pbVarint(buf.length), buf]);
}

function pbTs(field: number, secs: number): Buffer {
  return pbBytes(field, pbNum(1, secs));
}

function createAgyTestDb(
  dbPath: string,
  opts: {
    cascadeId: string;
    blobCascadeId?: string;
    parentCascadeId?: string;
    subagent?: { type: string; role: string };
    cwd: string;
    project?: string;
    source: number;
    steps: { idx: number; stepType: number; status: number; payload: Buffer; errorDetails?: Buffer }[];
  },
): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE trajectory_meta (trajectory_id text, cascade_id text, trajectory_type integer, source integer, PRIMARY KEY (trajectory_id));
    CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, has_subtrajectory numeric NOT NULL DEFAULT false, metadata blob, error_details blob, step_payload blob, PRIMARY KEY (idx));
    CREATE TABLE gen_metadata (idx integer, data blob, PRIMARY KEY (idx));
    CREATE TABLE trajectory_metadata_blob (id text DEFAULT "main", data blob, PRIMARY KEY (id));
  `);
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, ?)').run(
    `traj-${opts.cascadeId}`,
    opts.cascadeId,
    opts.source,
  );
  const blobParts: Buffer[] = [
    pbBytes(1, pbBytes(1, `file://${opts.cwd}`)),
    pbTs(2, 1796000000),
    pbBytes(3, `traj-${opts.cascadeId}`),
    pbBytes(6, opts.blobCascadeId ?? opts.cascadeId),
    pbBytes(7, `file://${opts.cwd}`),
  ];
  if (opts.parentCascadeId) blobParts.push(pbBytes(5, opts.parentCascadeId));
  if (opts.subagent) {
    blobParts.push(pbBytes(8, Buffer.concat([pbBytes(1, opts.subagent.type), pbBytes(2, opts.subagent.role)])));
  }
  if (opts.project) blobParts.push(pbBytes(18, opts.project));
  db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(Buffer.concat(blobParts));

  const genBlob = pbBytes(
    1,
    Buffer.concat([pbBytes(19, 'gemini-4-neon'), pbBytes(21, 'Gemini 4 Neon (XHigh)')]),
  );
  db.prepare('INSERT INTO gen_metadata VALUES (0, ?)').run(genBlob);

  const ins = db.prepare(
    'INSERT INTO steps (idx, step_type, status, error_details, step_payload) VALUES (?, ?, ?, ?, ?)',
  );
  for (const s of opts.steps) {
    ins.run(s.idx, s.stepType, s.status, s.errorDetails ?? null, s.payload);
  }
  db.close();
}

describe('Antigravity Desktop + Subagent + WAL support', () => {
  it('parses Desktop annotations title, UUID project_id, step_type 17, status enums, and submessage errors', async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'trace-review-agy-desktop-'));
    try {
      const convDir = path.join(tmp, 'antigravity', 'conversations');
      const annDir = path.join(tmp, 'antigravity', 'annotations');
      await mkdir(convDir, { recursive: true });
      await mkdir(annDir, { recursive: true });

      const cid = '11111111-1111-4111-8111-111111111111';
      const dbPath = path.join(convDir, `${cid}.db`);
      await writeFile(
        path.join(annDir, `${cid}.pbtxt`),
        'title:"[桌面端]-测试官方标题" last_user_view_time:{seconds:1797000000 nanos:0}\n',
      );

      const step0User = Buffer.concat([
        pbNum(1, 14),
        pbNum(4, 3),
        pbBytes(5, pbTs(1, 1796000001)),
        pbBytes(19, pbBytes(2, 'fallback prompt text')),
      ]);
      const step1Gen = Buffer.concat([
        pbNum(1, 15),
        pbNum(4, 3),
        pbBytes(5, Buffer.concat([pbTs(1, 1796000002), pbBytes(9, Buffer.concat([pbNum(2, 50), pbNum(3, 10)]))])),
        pbBytes(
          20,
          Buffer.concat([
            pbBytes(
              7,
              Buffer.concat([
                pbBytes(1, 'c_write'),
                pbBytes(2, 'write_file'),
                pbBytes(3, JSON.stringify({ Content: 'huge body', Path: '/Users/demo/repo/a.ts' })),
              ]),
            ),
            pbBytes(
              7,
              Buffer.concat([
                pbBytes(1, 'c_browser'),
                pbBytes(2, 'webview_browser'),
                pbBytes(3, JSON.stringify({ intention: 'Check preview page' })),
              ]),
            ),
            pbBytes(
              7,
              Buffer.concat([
                pbBytes(1, 'c_sub'),
                pbBytes(2, 'invoke_subagent'),
                pbBytes(3, JSON.stringify({ Role: 'Code Reviewer', TypeName: 'research', Prompt: 'audit' })),
              ]),
            ),
          ]),
        ),
      ]);
      // status=5 (cleared/compacted) — must NOT be flagged as error; toolName comes from header.4.2
      const step2Cleared = Buffer.concat([
        pbNum(1, 132),
        pbNum(4, 5),
        pbBytes(
          5,
          Buffer.concat([
            pbTs(1, 1796000003),
            pbBytes(4, Buffer.concat([pbBytes(1, 'c_write'), pbBytes(2, 'write_file')])),
          ]),
        ),
        pbBytes(140, pbBytes(2, pbBytes(1, 'ok'))),
      ]);
      // status=4 (invalid args) with protobuf submessage in field 31
      const step3Invalid = Buffer.concat([
        pbNum(1, 132),
        pbNum(4, 4),
        pbBytes(
          5,
          Buffer.concat([
            pbTs(1, 1796000004),
            pbBytes(4, Buffer.concat([pbBytes(1, 'c_browser'), pbBytes(2, 'webview_browser')])),
          ]),
        ),
        pbBytes(31, pbBytes(2, 'invalid arguments: bad url')),
      ]);
      // status=6 (cancelled)
      const step4Cancelled = Buffer.concat([
        pbNum(1, 132),
        pbNum(4, 6),
        pbBytes(
          5,
          Buffer.concat([
            pbTs(1, 1796000005),
            pbBytes(4, Buffer.concat([pbBytes(1, 'c_sub'), pbBytes(2, 'invoke_subagent')])),
          ]),
        ),
      ]);
      // step_type=17 (API error step with attempt number)
      const step5ApiErr = Buffer.concat([
        pbNum(1, 17),
        pbNum(4, 3),
        pbBytes(5, pbTs(1, 1796000006)),
        pbBytes(24, pbBytes(3, Buffer.concat([pbBytes(2, 'API error (attempt 2): unexpected EOF'), pbNum(7, 502)]))),
      ]);
      // step_type=15 with status=7 + error_details column
      const step6GenErr = Buffer.concat([
        pbNum(1, 15),
        pbNum(4, 7),
        pbBytes(5, pbTs(1, 1796000007)),
      ]);

      createAgyTestDb(dbPath, {
        cascadeId: cid,
        cwd: '/Users/demo/my-desktop-proj',
        project: '6139404a-7b02-4c9f-9770-c598953796fc', // Desktop project_id UUID
        source: 1,
        steps: [
          { idx: 0, stepType: 14, status: 3, payload: step0User },
          { idx: 1, stepType: 15, status: 3, payload: step1Gen },
          { idx: 2, stepType: 132, status: 5, payload: step2Cleared },
          { idx: 3, stepType: 132, status: 4, payload: step3Invalid },
          { idx: 4, stepType: 132, status: 6, payload: step4Cancelled },
          { idx: 5, stepType: 17, status: 3, payload: step5ApiErr },
          { idx: 6, stepType: 15, status: 7, payload: step6GenErr, errorDetails: pbBytes(2, 'stream reading error: EOF') },
        ],
      });

      const summary = await summarizeTraceFile(dbPath);
      expect(summary?.provider).toBe('agy');
      expect(summary?.title).toBe('[桌面端]-测试官方标题');
      expect(summary?.project).toBe('my-desktop-proj');

      const handle = await parseTraceFile(dbPath);
      const { run, events } = handle.parsed;
      expect(run.title).toBe('[桌面端]-测试官方标题');
      expect(run.project).toBe('my-desktop-proj');
      expect(run.notes).toContain('Antigravity App');
      expect(events.filter((e) => e.kind === 'unknown')).toHaveLength(0);

      // Tool classification & summaries
      const calls = events.filter((e) => e.kind === 'tool_call') as Extract<TraceEvent, { kind: 'tool_call' }>[];
      expect(calls.map((c) => [c.toolName, c.toolCategory, c.summary])).toEqual([
        ['write_file', 'write', '/Users/demo/repo/a.ts'],
        ['webview_browser', 'web', 'Check preview page'],
        ['invoke_subagent', 'task', 'Code Reviewer'],
      ]);

      // Tool results: cleared(5) ok, invalid(4) clean error, cancelled(6) interrupted
      const results = events.filter((e) => e.kind === 'tool_result') as Extract<TraceEvent, { kind: 'tool_result' }>[];
      expect(results[0]!.toolName).toBe('write_file');
      expect(results[0]!.isError).toBe(false);
      expect(results[1]!.toolName).toBe('webview_browser');
      expect(results[1]!.isError).toBe(true);
      expect(results[1]!.output).toBe('invalid arguments: bad url');
      expect(results[2]!.isError).toBe(true);
      expect(results[2]!.interrupted).toBe(true);

      // Error events: step_type=17 + failed generation
      const errors = events.filter((e) => e.kind === 'error') as Extract<TraceEvent, { kind: 'error' }>[];
      expect(errors).toHaveLength(2);
      expect(errors[0]!.message).toContain('unexpected EOF');
      expect(errors[0]!.retryAttempt).toBe(2);
      expect(errors[1]!.message).toBe('stream reading error: EOF');
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('uses trajectory_meta.cascade_id for subagents so they never collide with parents', async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'trace-review-agy-sub-'));
    try {
      const convDir = path.join(tmp, 'antigravity', 'conversations');
      await mkdir(convDir, { recursive: true });
      const parentId = '22222222-2222-4222-8222-222222222222';
      const subId = '33333333-3333-4333-8333-333333333333';
      const subPath = path.join(convDir, `${subId}.db`);

      createAgyTestDb(subPath, {
        cascadeId: subId,
        blobCascadeId: parentId, // mirrors real Desktop subagent DBs
        parentCascadeId: parentId,
        subagent: { type: 'browser', role: 'Blog Preview Browser' },
        cwd: '/Users/demo/site',
        source: 1,
        steps: [
          {
            idx: 0,
            stepType: 15,
            status: 3,
            payload: Buffer.concat([pbNum(1, 15), pbNum(4, 3), pbBytes(5, pbTs(1, 1796000010)), pbBytes(20, pbBytes(8, 'Done'))]),
          },
        ],
      });

      const summary = await summarizeTraceFile(subPath);
      expect(summary?.id).toContain(subId);
      expect(summary?.id).not.toContain(parentId);
      expect(summary?.title).toBe('[browser] Blog Preview Browser');

      const handle = await parseTraceFile(subPath);
      expect(handle.parsed.run.title).toBe('[browser] Blog Preview Browser');
      expect(handle.parsed.run.notes).toContain(`subagent of ${parentId}`);
      expect(handle.parsed.run.notes).toContain('subagent: browser · Blog Preview Browser');
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('handles WAL-aware stat, dual-root scanning, deduplication, and live annotation renames', async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'trace-review-agy-dual-'));
    const realHome = process.env.HOME;
    process.env.HOME = tmp;
    try {
      const desktopConv = path.join(tmp, 'antigravity', 'conversations');
      const desktopAnn = path.join(tmp, 'antigravity', 'annotations');
      const cliConv = path.join(tmp, 'antigravity-cli', 'conversations');
      await mkdir(desktopConv, { recursive: true });
      await mkdir(desktopAnn, { recursive: true });
      await mkdir(cliConv, { recursive: true });

      const deskId = 'aaaa1111-1111-4111-8111-111111111111';
      const cliId = 'bbbb2222-2222-4222-8222-222222222222';
      const deskDb = path.join(desktopConv, `${deskId}.db`);
      const cliDb = path.join(cliConv, `${cliId}.db`);
      const dupCliDb = path.join(cliConv, `${deskId}.db`);

      const step = Buffer.concat([
        pbNum(1, 14),
        pbNum(4, 3),
        pbBytes(5, pbTs(1, 1796000020)),
        pbBytes(19, pbBytes(2, 'hello')),
      ]);
      createAgyTestDb(deskDb, { cascadeId: deskId, cwd: '/Users/demo/app', source: 1, steps: [{ idx: 0, stepType: 14, status: 3, payload: step }] });
      createAgyTestDb(cliDb, { cascadeId: cliId, cwd: '/Users/demo/term', source: 17, steps: [{ idx: 0, stepType: 14, status: 3, payload: step }] });
      createAgyTestDb(dupCliDb, { cascadeId: deskId, cwd: '/Users/demo/dup', source: 17, steps: [{ idx: 0, stepType: 14, status: 3, payload: step }] });

      // Backdate deskDb to verify 0-byte -wal does NOT bump mtime, whereas non-empty -wal DOES.
      const oldSec = Math.floor(Date.now() / 1000) - 3600;
      await utimes(deskDb, oldSec, oldSec);
      const baseStat = await statAgyDb(deskDb);
      expect(baseStat).not.toBeNull();

      await writeFile(`${deskDb}-wal`, Buffer.alloc(0));
      const zeroWalStat = await statAgyDb(deskDb);
      expect(zeroWalStat?.mtimeMs).toBe(baseStat!.mtimeMs);
      expect(zeroWalStat?.size).toBe(baseStat!.size);

      await writeFile(`${deskDb}-wal`, Buffer.from('non-empty wal frame'));
      const activeWalStat = await statAgyDb(deskDb);
      expect(activeWalStat!.size).toBeGreaterThan(baseStat!.size);
      expect(activeWalStat!.mtimeMs).toBeGreaterThan(baseStat!.mtimeMs);
      await rm(`${deskDb}-wal`);

      // Library scans BOTH Desktop and CLI roots and deduplicates deskId.db.
      const lib = new Library({
        claudeDir: path.join(tmp, 'none'),
        codexDir: path.join(tmp, 'none'),
        archivedCodexDir: path.join(tmp, 'none'),
        opencodeDir: path.join(tmp, 'none'),
        piDir: path.join(tmp, 'none'),
        agyDirs: [desktopConv, cliConv],
        extraDirs: [],
      });
      await lib.scan(true);
      expect(lib.all()).toHaveLength(2);
      const deskSummary = lib.all().find((s) => s.filePath === deskDb);
      const cliSummary = lib.all().find((s) => s.filePath === cliDb);
      expect(deskSummary?.project).toBe('app');
      expect(cliSummary?.project).toBe('term');

      // Writing an annotation rename updates cached summary title on normal rescan without modifying the DB.
      await writeFile(path.join(desktopAnn, `${deskId}.pbtxt`), 'title:"Renamed in Desktop"\n');
      await lib.scan(false);
      expect(lib.all().find((s) => s.filePath === deskDb)?.title).toBe('Renamed in Desktop');
    } finally {
      process.env.HOME = realHome;
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
