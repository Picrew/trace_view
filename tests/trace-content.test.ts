import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseTraceFile, summarizeTraceFile } from '../src/core/run-builder.js';
import { createTraceReviewServer } from '../src/server/index.js';
import { searchRun } from '../src/server/api.js';
import { defaultDirs, Library } from '../src/server/scanner.js';

const lines = (...items: unknown[]) => items.map(item => JSON.stringify(item)).join('\n') + '\n';
const response = (payload: unknown) => ({ type: 'response_item', payload });

describe('trace content and source identity', () => {
  const home = process.env.HOME;
  let tmp: string;
  let file: string;
  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), 'trace-content-'));
    process.env.HOME = tmp;
    file = path.join(tmp, 'run.jsonl');
  });
  afterEach(async () => {
    process.env.HOME = home;
    await rm(tmp, { recursive: true, force: true });
  });

  it('rejects stale detail, raw and search reads after a rewrite but tolerates eviction', async () => {
    await writeFile(file, lines({ role: 'user', content: 'original' }));
    const server = await createTraceReviewServer({ port: 0, extraDirs: [tmp] });
    try {
      const base = 'http://127.0.0.1:' + server.port + '/api';
      const { sessions } = await (await fetch(base + '/library')).json();
      const run = base + '/runs/' + encodeURIComponent(sessions[0].id);
      const { generation } = await (await fetch(run + '/snapshot')).json();
      expect(generation).toBeTruthy();
      const headers = { 'X-Trace-Generation': generation };
      server.cache.clear();
      expect((await fetch(run + '/raw/e0', { headers })).status).toBe(200);
      await writeFile(file, lines({ role: 'user', content: 'replacement' }));
      for (const route of ['/raw/e0', '/events/e0', '/search?q=replacement']) {
        expect((await fetch(run + route, { headers })).status).toBe(409);
      }
      const fresh = await (await fetch(run + '/snapshot')).json();
      expect(fresh.generation).not.toBe(generation);
      expect(fresh.events[0].text).toBe('replacement');
    } finally {
      server.close();
      server.server.closeAllConnections();
    }
  });

  it('returns a resumable cursor at page boundaries and excludes newer live events', async () => {
    await writeFile(file, lines(...Array.from({ length: 270 }, (_, i) => ({ role: 'user', content: 'case-' + i }))));
    const server = await createTraceReviewServer({ port: 0, extraDirs: [tmp] });
    try {
      const base = 'http://127.0.0.1:' + server.port + '/api';
      const { sessions } = await (await fetch(base + '/library')).json();
      const url = base + '/runs/' + encodeURIComponent(sessions[0].id) + '/search?q=case-&limit=200&until=259';
      const first = await (await fetch(url)).json();
      expect(first).toMatchObject({ truncated: true, through: 199 });
      const second = await (await fetch(url + '&after=' + first.through)).json();
      expect(second).toMatchObject({ truncated: false, through: 259 });
      expect(second.matches).toHaveLength(60);
      expect(second.matches[0].seq).toBe(200);
    } finally {
      server.close();
      server.server.closeAllConnections();
    }
  });

  it('counts Codex commands and uses exit codes instead of keywords in stdout', async () => {
    const outputs = [
      'Process exited with code 1\nOutput:\n1 test failed',
      'Process exited with code 0\nOutput:\n{"error":null}',
      JSON.stringify({ metadata: { exit_code: 42 }, output: 'not found' }),
      'Output:\nProcess exited with code 2',
    ];
    const calls = outputs.flatMap((output, i) => [
      response({ type: 'function_call', name: 'exec_command', arguments: '{"cmd":"npm test"}', call_id: String(i) }),
      response({ type: 'function_call_output', call_id: String(i), output }),
    ]);
    await writeFile(file, lines(...calls,
      response({ type: 'custom_tool_call', name: 'exec', input: 'example', call_id: 'script' }),
      response({ type: 'custom_tool_call_output', call_id: 'script',
        output: JSON.stringify([{ type: 'input_text', text: 'Script exited with code 3\nOutput:\nfailed' }]) }),
    ));
    const { parsed } = await parseTraceFile(file);
    const results = parsed.events.filter(e => e.kind === 'tool_result');
    expect(results.map(e => e.exitCode)).toEqual([1, 0, 42, undefined, 3]);
    expect(results.map(e => e.isError)).toEqual([true, false, true, undefined, true]);
    expect(parsed.run.stats).toMatchObject({ commandsRun: 5, errors: 3 });
  });

  it('attributes long output to one block and excludes unrelated source fields', async () => {
    const content = ['a', 'b'].map(id => ({
      type: 'tool_result', tool_use_id: id, content: 'x'.repeat(6000) + 'end_' + id,
    }));
    await writeFile(file, lines({
      type: 'user', uuid: 'never_match_metadata', sessionId: 'test', message: { role: 'user', content },
    }));
    const handle = await parseTraceFile(file);
    const hits = await searchRun(handle, 'end_b');
    expect(hits.matches).toMatchObject([{ eventId: 'e1', matchedInRaw: true }]);
    expect((await searchRun(handle, 'never_match_metadata')).matches).toEqual([]);
    const first = await searchRun(handle, 'end_', 1);
    expect(first.matches).toMatchObject([{ eventId: 'e0' }]);
    expect(first.truncated).toBe(true);
    const rest = await searchRun(handle, 'end_', 1, first.matches[0].seq);
    expect(rest.matches).toMatchObject([{ eventId: 'e1' }]);
    expect(rest.truncated).toBe(false);
  });

  it('keeps the ordinal of repeated text blocks when replaying a line', async () => {
    const content = ['first', 'second'].map(id => ({ type: 'text', text: 'z'.repeat(35000) + id }));
    await writeFile(file, lines({
      type: 'assistant', uuid: 'm', sessionId: 'test', message: { role: 'assistant', id: 'msg', content },
    }));
    const handle = await parseTraceFile(file);
    const messages = handle.parsed.events.filter(e => e.kind === 'assistant_message');
    expect(messages).toHaveLength(2);
    expect((await searchRun(handle, 'second')).matches).toMatchObject([{ eventId: messages[1].id }]);
  });

  it('detects a Codex header longer than the summary and detail sniffing windows', async () => {
    await writeFile(file, lines(
      { type: 'session_meta', payload: { id: 'large', instructions: '说明'.repeat(100000) } },
      response({ type: 'message', role: 'user', content: [{ text: 'hello' }] }),
    ));
    const summary = await summarizeTraceFile(file);
    const { parsed } = await parseTraceFile(file);
    expect(summary?.provider).toBe('codex');
    expect(parsed.run.id).toBe(summary?.id);
    expect(parsed.run.stats.userMessages).toBe(1);
  });

  it('refreshes a cached Codex title renamed while the library was closed', async () => {
    const dirs = defaultDirs();
    await mkdir(dirs.codexDir, { recursive: true });
    const index = path.join(tmp, '.codex', 'session_index.jsonl');
    const rollout = path.join(dirs.codexDir, 'rollout.jsonl');
    await writeFile(index, lines({ id: 'test', thread_name: 'first' }));
    await writeFile(rollout, lines({ type: 'session_meta', payload: { id: 'test' } }));
    const first = new Library(dirs);
    await first.scan();
    expect(first.findByPath(rollout)?.title).toBe('first');
    await appendFile(index, lines({ id: 'test', thread_name: 'renamed' }));
    const second = new Library(dirs);
    await second.loadCache();
    await second.scan();
    expect(second.findByPath(rollout)?.title).toBe('renamed');
  });
});
