import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createTraceReviewServer, type TraceReviewServer } from '../src/server/index.js';
import type { HarborImportResult, ParsedRun, SessionSummary } from '../src/core/schema.js';
import { buildRows } from '../web/src/rows.js';

const atif = {
  schema_version: 'ATIF-v1.7', session_id: 'trial/demo', agent: { name: 'demo', model_name: 'sample-model' },
  steps: [
    { step_id: 1, source: 'system', message: 'Do the task.' },
    { step_id: 2, source: 'user', message: [{ type: 'text', text: '检查测试' }, { type: 'image', source: {} }] },
    {
      step_id: 3, timestamp: '2026-01-02T10:00:00Z', source: 'agent', reasoning_content: 'Consider both tools.',
      message: 'Checking', metrics: { prompt_tokens: 40, completion_tokens: 5, cached_tokens: 10, extra: { reasoning_tokens: 3 } },
      tool_calls: [
        { tool_call_id: 'a', function_name: 'bash', arguments: { cmd: 'npm test' } },
        { tool_call_id: 'b', function_name: 'read_file', arguments: { path: 'a.txt' } },
      ],
      observation: { results: [
        { source_call_id: 'b', content: 'part one' }, { source_call_id: 'b', content: 'part two' },
        { source_call_id: 'a', content: 'Process exited with code 1\nOutput:\nfailed' },
      ] },
    },
    { step_id: 4, timestamp: '2026-01-02T10:00:04Z', source: 'agent', message: 'Done' },
  ],
  final_metrics: { total_prompt_tokens: 100, total_completion_tokens: 12, total_cost_usd: 0.03 },
};
const rollout = {
  example_id: 0, info: { task_name: 'Check totals' }, reward: 0, is_completed: true, timing: { total: 2.5 },
  token_usage: { input_tokens: 50, output_tokens: 25 },
  prompt: [{ role: 'user', content: 'Calculate' }],
  completion: [
    { role: 'assistant', content: '', tool_calls: [JSON.stringify({ id: 'c', name: 'calc', arguments: '{"n":2}' })] },
    { role: 'tool', tool_call_id: 'c', content: '4' },
    { role: 'assistant', content: 'Four' },
  ],
};

describe('explicit offline Harbor imports', () => {
  const previous = process.env.HOME;
  let dir: string;
  let server: TraceReviewServer;
  let base: string;
  async function start() {
    server = await createTraceReviewServer({ port: 0 });
    base = `http://127.0.0.1:${server.port}/api`;
    await fetch(base + '/library').then(res => res.json());
  }
  function stop() {
    server.close();
    server.server.closeAllConnections();
  }
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'tr-harbor-'));
    process.env.HOME = dir;
    await start();
  });
  afterEach(async () => {
    stop();
    if (previous) process.env.HOME = previous;
    else delete process.env.HOME;
    await rm(dir, { recursive: true, force: true });
  });

  const post = (route: string, body: string) => fetch(base + route, {
    method: 'POST', headers: { 'X-Trace-Review': '1' }, body,
  });
  async function upload(name: string, data: string): Promise<HarborImportResult> {
    const response = await post('/import/harbor?name=' + encodeURIComponent(name), data);
    expect(response.status).toBe(200);
    return (await response.json()).results[0];
  }
  const open = async (id: string): Promise<ParsedRun> => (await fetch(base + '/runs/' + id + '/snapshot')).json();
  const list = async (): Promise<SessionSummary[]> => (await (await fetch(base + '/library?rebuild=1')).json()).sessions;

  it('imports every example shown in the offline guide, including both JSONL lines', async () => {
    const files = ['agent/trajectory.json', 'trajectory.native.json', 'rollouts.jsonl'];
    for (const name of files) {
      const contents = await readFile(path.join('docs/harbor', name), 'utf8');
      const report = await upload(path.basename(name), contents);
      expect(report).toMatchObject({ imported: name.endsWith('.jsonl') ? 2 : 1, duplicates: 0, skipped: 0 });
    }
    const sessions = await list();
    expect(sessions).toHaveLength(4);
    expect(sessions.filter(s => s.harbor?.reward !== undefined).map(s => s.harbor?.reward)).toEqual([1, 0]);
    for (const session of sessions) {
      const { events } = await open(session.id);
      expect(events.map(event => event.kind)).toEqual(['user_message', 'turn_boundary', 'assistant_message']);
    }
  });

  it('displays original steps, metrics, parallel tools and out-of-order observations', async () => {
    const report = await upload('trajectory.json', JSON.stringify(atif, null, 2));
    expect(report).toMatchObject({ imported: 1, duplicates: 0, skipped: 0 });
    const { run, events } = await open(report.firstId!);
    expect(run).toMatchObject({
      id: report.firstId, live: false, provider: 'harbor', costUSD: 0.03, durationMs: 4000,
      models: ['sample-model'], harbor: { steps: 4, sessionId: 'trial/demo' },
      usage: { totalTokens: 112, inputTokens: 100, outputTokens: 12, cachedInputTokens: 10, reasoningTokens: 3 },
      stats: { toolCalls: 2, toolResults: 2, errors: 1, requests: 2, reasoning: 1, commandsRun: 1 },
    });
    expect(run.title).toContain('检查测试');
    const tools = buildRows(events).filter(row => row.kind === 'tool');
    expect(tools[0].pair).toMatchObject({ call: { callId: 'a' }, result: { exitCode: 1, isError: true } });
    expect(tools[1].pair.result?.output).toBe('part one\npart two');
    const result = await fetch(base + '/runs/' + run.id + '/raw/' + tools[0].pair.call!.id);
    expect((await result.json()).raw).toEqual(atif.steps[2]);
    expect((await fetch(base + '/runs/' + run.id + '/stream')).status).toBe(400);
  });

  it('splits JSONL rows, isolates malformed lines, retains zero reward and decodes string calls', async () => {
    const r = await upload('批次.jsonl', '\ufeff' + JSON.stringify(rollout) + '\r\n\n{bad}\n' + JSON.stringify(atif));
    expect(r).toMatchObject({ imported: 2, skipped: 1, issues: ['Line 3 · Invalid JSON'] });
    const { run, events } = await open(r.firstId!);
    expect(run).toMatchObject({ title: 'Check totals', harbor: { reward: 0, record: 1 }, durationMs: 2500, usage: { totalTokens: 75 } });
    expect(events.find(e => e.kind === 'tool_call')).toMatchObject({ toolName: 'calc', input: { n: 2 } });
    expect(events.find(e => e.kind === 'tool_result')).toMatchObject({ toolName: 'calc', output: '4' });
    expect((await list()).map(s => s.harbor?.record).sort()).toEqual([1, 4]);
  });

  it('accepts multiple local paths, keeps originals and survives restart', async () => {
    const first = path.join(dir, 'one.json'), second = path.join(dir, 'two.jsonl');
    await writeFile(first, JSON.stringify(atif));
    await writeFile(second, JSON.stringify({ ...atif, session_id: 'second' }));
    expect(await list()).toEqual([]);
    const input = { paths: [first, second, path.join(dir, 'missing.json')] };
    const reports = (await (await post('/import/harbor', JSON.stringify(input))).json()).results;
    expect(reports.map((r: HarborImportResult) => r.imported)).toEqual([1, 1, 0]);
    expect(reports[2].skipped).toBe(1);
    await rm(second);
    stop();
    await start();
    expect(await list()).toHaveLength(2);
    expect((await open(reports[1].firstId)).run.live).toBe(false);
    await post('/harbor/remove', JSON.stringify({ ids: [reports[0].firstId] }));
    expect(JSON.parse(await readFile(first, 'utf8'))).toEqual(atif);
    expect(await list()).toHaveLength(1);
    expect((await fetch(base + '/runs/' + reports[0].firstId + '/snapshot')).status).toBe(404);
  });

  it('deduplicates identical content across batches and different filenames, without conflating trial IDs', async () => {
    const result = await upload('runs.json', JSON.stringify([atif, atif, { ...atif, reward: 1 }]));
    expect(result).toMatchObject({ imported: 2, duplicates: 1 });
    const again = await upload('renamed.json', JSON.stringify(atif, null, 2));
    expect(again).toMatchObject({ imported: 0, duplicates: 1, firstId: result.firstId });
    expect(await readdir(path.join(dir, '.trace-review', 'harbor'))).toHaveLength(2);
  });

  it('supports one ATIF step per line and reports missing observations without fabricating results', async () => {
    const step = { ...atif.steps[2], observation: undefined };
    const { firstId } = await upload('steps.jsonl', [atif.steps[1], step].map(o => JSON.stringify(o)).join('\n'));
    const { run } = await open(firstId!);
    expect(run.stats).toMatchObject({ toolCalls: 2, toolResults: 0, userMessages: 1 });
  });

  it('reads native messages and searches beyond the preview in a payload larger than 1 MiB', async () => {
    const doc = { messages: [
      { role: 'user', content: 'Read it' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c', function: { name: 'Read', arguments: '{"path":"demo"}' } }] },
      { role: 'tool', tool_call_id: 'c', content: '文'.repeat(400000) + 'last-mark' },
    ] };
    const r = await upload('trajectory.native.json', JSON.stringify(doc));
    const { run, events } = await open(r.firstId!);
    expect(run.stats.toolCalls).toBe(1);
    expect(events.at(-1)).toMatchObject({ kind: 'tool_result', truncated: true });
    const hits = await (await fetch(base + '/runs/' + run.id + '/search?q=last-mark')).json();
    expect(hits.matches).toMatchObject([{ eventId: events.at(-1)!.id, matchedInRaw: true }]);
  });

  it('imports embedded ATIF children separately and never follows external paths', async () => {
    const parent = {
      trajectory: { ...atif, schema_version: 'ATIF-v1.8', trajectory_id: 'main', subagent_trajectories: [
        { ...atif, trajectory_id: 'child', agent: { name: 'worker' } },
      ] },
      verifier_result: { rewards: { reward: 0.75 } },
    };
    const r = await upload('parent.json', JSON.stringify(parent));
    expect(r.imported).toBe(2);
    expect((await open(r.firstId!)).run.harbor).toMatchObject({ trajectoryId: 'main', reward: 0.75 });
    expect((await list()).some(s => s.harbor?.trajectoryId === 'child')).toBe(true);
  });

  it('keeps distinct step sequences separate and in line order after restart', async () => {
    const steps = [atif.steps[0], atif.steps[1], atif.steps[0], { ...atif.steps[1], message: 'Next task' }];
    const r = await upload('steps.jsonl', steps.map(s => JSON.stringify(s)).join('\n'));
    expect(r.imported).toBe(2);
    stop();
    await start();
    expect((await list()).map(s => s.harbor?.record)).toEqual([1, 3]);
  });

  it('rejects manifests, result-only files and empty documents without polluting the library', async () => {
    for (const data of ['{}', '[]', '{"steps":[]}', '{"task_id":"x","trajectory_path":"/tmp/file"}', 'bad-json']) {
      const report = await upload('result.json', data);
      expect(report).toMatchObject({ imported: 0, skipped: 1 });
    }
    expect(await list()).toHaveLength(0);
  });

  it('checks local request origin and rejects non-Harbor removals and relative paths', async () => {
    for (const route of ['/import/harbor?name=test.json', '/harbor/remove']) {
      const response = await fetch(base + route, { method: 'POST', headers: { Origin: 'https://other.example' }, body: '{}' });
      expect(response.status).toBe(403);
    }
    expect((await post('/import/harbor', '{"paths":["test.json"]}')).status).toBe(400);
    expect((await post('/harbor/remove', '{"ids":["codex:123"]}')).status).toBe(400);
  });
});
