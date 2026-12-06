import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Buffer } from 'node:buffer';
import { AgyAdapter } from '../src/core/adapters/agy.js';
import { defaultParseCtx } from '../src/core/adapter.js';
import {
  looksLikeAgyConversation,
  projectAgyConversation,
} from '../src/core/agy-projector.js';
import {
  parseTraceFile,
  readEventRaw,
  summarizeTraceFile,
} from '../src/core/run-builder.js';
import type { TraceEvent } from '../src/core/schema.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(__dirname, 'fixtures', 'agy-conversation.db');

describe('AgyAdapter', () => {
  const adapter = new AgyAdapter();

  it('detects agy virtual lines', () => {
    expect(adapter.detect([{ type: 'agy_session' }, { type: 'agy_step' }])).toBe(true);
    expect(adapter.detect([{ type: 'message', message: { role: 'user' } }])).toBe(false);
  });

  it('recognizes conversation paths', () => {
    expect(
      looksLikeAgyConversation(
        '/Users/x/.gemini/antigravity-cli/conversations/07b79dea-af56-4b7a-b3b2-64c4b95b2dcb.db',
      ),
    ).toBe(true);
    expect(looksLikeAgyConversation('/Users/x/.codex/sessions/2026/11/27/x.jsonl')).toBe(false);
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
