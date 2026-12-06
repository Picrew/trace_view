import { stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import type { RawLine } from './reader.js';

/**
 * agy (Antigravity CLI, binary at ~/.local/bin/agy) stores each conversation
 * as one SQLite database with protobuf blobs:
 *
 *   ~/.gemini/antigravity-cli/conversations/<cascadeId>.db
 *
 *     steps(idx, step_type, status, has_subtrajectory, metadata,
 *           error_details, step_payload, …)   — one row per step
 *     gen_metadata(idx, data)                 — one row per model generation
 *     trajectory_metadata_blob(id='main', data) — session-level metadata
 *
 * Decoded protobuf layout (reverse-engineered, v1.5.18):
 *
 *   step_payload.1  step_type enum:
 *       14 = user prompt, 15 = model generation (assistant),
 *      132 = tool call result, 101 = injected reminder, 23 = session summary
 *   step_payload.4  status enum: 3 = done, 6 = cancelled, 7 = error
 *   step_payload.5  step header:
 *       .1 = created (secs), .2 = nanos, .3 kind?, .4 = tool call info
 *           { 1: call_id, 3: args json }, .6/.7/.8 = gen timing
 *           (first update / done), .9 = usage { 1: model enum, 2: input,
 *           3: output, 5: reasoning }, .12 = author client id,
 *       .20 = lineage { 1: trajectoryId, 2: step idx, 3: generation ordinal,
 *           4: cascadeId }, .26 = dependency timestamps, .32 = finished at
 *   step_payload.19 user payload { 2: text, 9: attachments }
 *   step_payload.20 assistant payload { 1/.8: final text (identical),
 *           3: thinking preview, 7: tool calls
 *           { 1: call_id, 2: tool name, 3: args json }, 12: finish enum }
 *   step_payload.30 summary payload { 5: compaction summary text }
 *   step_payload.114 reminder payload { 1: text, 3: reminder key }
 *   step_payload.140 tool result payload { 1: kv metadata, 2: output
 *           { 1: output text, 3: detail { 10: terminal { 1: cmd, 2: cwd,
 *              3: exit code, 4: stdout, 5: ? } } , 7: output file url } }
 *   step_payload.31 error text (status=7 rows also carry error_details)
 *
 *   gen_metadata.data.19 model id string, .21 model display name,
 *           .1.4 usage { 2: input, 3: output, 5: reasoning }
 *   trajectory_metadata_blob.1 cwd url, .2 created, .3 trajectoryId,
 *           .6 cascadeId, .7 cwd, .18 project name
 *
 * The line-oriented pipeline (one JSONL = one run) consumes a virtual JSONL
 * stream projected from the DB (mirrors the OpenCode projector):
 *
 *   {"type":"agy_session", …}      — from trajectory_metadata_blob
 *   {"type":"agy_step", …}         — one per steps row, payload flattened
 *
 * `loc` offsets point into this virtual stream; raw-JSON lookups slice it.
 * Live tail reuses the OpenCode mtime rule: any rewrite → full re-projection.
 * See docs/trace-format-research.md §8.
 */
export interface Projection {
  lines: RawLine[];
  text: string;
  totalBytes: number;
  /** Steps that failed to decode (corrupt protobuf). */
  skippedSteps: number;
}

export function looksLikeAgyConversation(filePath: string): boolean {
  // …/antigravity-cli/conversations/<uuid>.db
  return /[/\\]antigravity-cli[/\\]conversations[/\\][^/\\]+\.db$/.test(filePath);
}

// ---------------------------------------------------------------------------
// Minimal protobuf wire-format reader. Only what these blobs need: repeated
// fields, length-delimited submessages, varints. Unknown fields are skipped.
// ---------------------------------------------------------------------------

export interface PbField {
  field: number;
  wireType: number;
  /** varint / fixed value (wireType 0/1/5) */
  num?: bigint;
  /** length-delimited bytes (wireType 2) */
  bytes?: Buffer;
}

export function readFields(buf: Buffer): PbField[] | null {
  const out: PbField[] = [];
  let i = 0;
  while (i < buf.length) {
    const tag = readVarint(buf, i);
    if (!tag) return null;
    i = tag.next;
    const field = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (field === 0) return null;
    if (wireType === 0) {
      const v = readVarint(buf, i);
      if (!v) return null;
      i = v.next;
      out.push({ field, wireType, num: v.value });
    } else if (wireType === 2) {
      const len = readVarint(buf, i);
      if (!len) return null;
      i = len.next;
      const l = Number(len.value);
      if (l > buf.length - i) return null;
      out.push({ field, wireType, bytes: buf.subarray(i, i + l) });
      i += l;
    } else if (wireType === 5) {
      if (i + 4 > buf.length) return null;
      out.push({ field, wireType, num: BigInt(buf.readUInt32LE(i)) });
      i += 4;
    } else if (wireType === 1) {
      if (i + 8 > buf.length) return null;
      out.push({ field, wireType, num: buf.readBigUInt64LE(i) });
      i += 8;
    } else {
      return null; // groups (3/4) and anything else: treat as corrupt
    }
  }
  return out;
}

function readVarint(buf: Buffer, start: number): { value: bigint; next: number } | null {
  let value = 0n;
  let shift = 0n;
  let i = start;
  while (i < buf.length) {
    const b = buf[i]!;
    i += 1;
    value |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value, next: i };
    shift += 7n;
    if (shift > 63n) return null; // runaway varint
  }
  return null;
}

function fieldsOf(f: PbField | undefined): PbField[] | null {
  return f?.bytes ? readFields(f.bytes) : null;
}

function strOf(f: PbField | undefined): string | undefined {
  return f?.bytes ? f.bytes.toString('utf8') : undefined;
}

function numOf(f: PbField | undefined): number | undefined {
  if (f?.num === undefined) return undefined;
  const n = Number(f.num);
  return Number.isSafeInteger(n) ? n : undefined;
}

/** Timestamp message { 1: seconds, 2: nanos } → epoch ms. */
function tsOf(fields: PbField[] | null): number | undefined {
  if (!fields) return undefined;
  const secs = numOf(fields.find((f) => f.field === 1));
  if (secs === undefined) return undefined;
  const nanos = numOf(fields.find((f) => f.field === 2)) ?? 0;
  return secs * 1000 + Math.floor(nanos / 1_000_000);
}

/** Key/value metadata: repeated { 1: key, 2: value } → plain object. */
function kvOf(fields: PbField[] | null): Record<string, string> | undefined {
  if (!fields) return undefined;
  const out: Record<string, string> = {};
  let any = false;
  for (const f of fields) {
    if (f.field !== 1 || !f.bytes) continue;
    const kv = readFields(f.bytes);
    if (!kv) continue;
    const k = strOf(kv.find((x) => x.field === 1));
    const v = strOf(kv.find((x) => x.field === 2));
    if (k !== undefined) {
      out[k] = v ?? '';
      any = true;
    }
  }
  return any ? out : undefined;
}

function fileUrlToPath(url: string | undefined): string | undefined {
  if (!url?.startsWith('file://')) return url;
  try {
    return decodeURIComponent(new URL(url).pathname);
  } catch {
    return url.slice('file://'.length);
  }
}

// ---------------------------------------------------------------------------
// SQLite access via node:sqlite (Node ≥ 22.5; the SEA base ships it).
// A missing/incompatible module → agy sessions simply don't appear.
// ---------------------------------------------------------------------------

function openAgyDb(filePath: string): {
  query: (sql: string) => { idx: number; step_type: number; status: number; payload: Uint8Array }[];
  queryGen: (sql: string) => { idx: number; data: Uint8Array }[];
  queryOne: (sql: string) => { data: Uint8Array } | undefined;
  close(): void;
} | null {
  try {
    // createRequire works in ESM (tsx/dev) and the CJS SEA bundle alike.
    const require = createRequire(import.meta.url);
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(filePath, { readOnly: true });
    return {
      query: (sql) =>
        db.prepare(sql).all() as { idx: number; step_type: number; status: number; payload: Uint8Array }[],
      queryGen: (sql) => db.prepare(sql).all() as { idx: number; data: Uint8Array }[],
      queryOne: (sql) => db.prepare(sql).get() as { data: Uint8Array } | undefined,
      close: () => db.close(),
    };
  } catch {
    return null;
  }
}

/** Project one agy conversation DB into the virtual JSONL stream. */
export async function projectAgyConversation(dbPath: string): Promise<Projection> {
  const st = await stat(dbPath).catch(() => null);
  if (!st?.isFile()) throw new Error(`not a file: ${dbPath}`);

  const db = openAgyDb(dbPath);
  if (!db) throw new Error('agy sessions need node:sqlite (Node ≥ 22.5)');

  const texts: string[] = [];
  let skippedSteps = 0;
  try {
    // --- session header (trajectory_metadata_blob id='main') ---
    let session: Record<string, unknown> = { type: 'agy_session' };
    try {
      const row = db.queryOne("SELECT data FROM trajectory_metadata_blob WHERE id='main'");
      if (row) session = decodeSessionHeader(Buffer.from(row.data)) ?? session;
    } catch {
      /* table missing → default header */
    }
    texts.push(JSON.stringify(session));

    // --- model generations (per-request model + usage) ---
    const gens = new Map<number, { model?: string; display?: string }>();
    try {
      for (const row of db.queryGen('SELECT idx, data FROM gen_metadata ORDER BY idx')) {
        const g = decodeGenMetadata(Buffer.from(row.data));
        if (g) gens.set(row.idx, g);
      }
    } catch {
      /* table missing → steps carry their own usage */
    }

    // --- steps ---
    let rows: { idx: number; step_type: number; status: number; payload: Uint8Array }[] = [];
    try {
      rows = db.query('SELECT idx, step_type, status, step_payload AS payload FROM steps ORDER BY idx');
    } catch {
      /* empty projection */
    }
    for (const row of rows) {
      const line = decodeStep(Buffer.from(row.payload), row.idx, row.status, (i) => gens.get(i));
      if (line) texts.push(JSON.stringify(line));
      else skippedSteps++;
    }
  } finally {
    db.close();
  }

  // Build byte-accurate line index over the virtual stream.
  const lines: RawLine[] = [];
  let offset = 0;
  for (const text of texts) {
    const length = Buffer.byteLength(text, 'utf8');
    lines.push({ offset, length, text });
    offset += length + 1; // + newline
  }
  return { lines, text: texts.join('\n') + '\n', totalBytes: offset, skippedSteps };
}

function decodeSessionHeader(buf: Buffer): Record<string, unknown> | null {
  const fields = readFields(buf);
  if (!fields) return null;
  const out: Record<string, unknown> = { type: 'agy_session' };
  const cwdUrl = strOf(fields.find((f) => f.field === 7)) ?? strOf(fields.find((f) => f.field === 1));
  const cwd = fileUrlToPath(cwdUrl);
  if (cwd) out.cwd = cwd;
  const created = tsOf(fieldsOf(fields.find((f) => f.field === 2)));
  if (created !== undefined) out.createdMs = created;
  const trajectoryId = strOf(fields.find((f) => f.field === 3));
  if (trajectoryId) out.trajectoryId = trajectoryId;
  const cascadeId = strOf(fields.find((f) => f.field === 6));
  if (cascadeId) out.cascadeId = cascadeId;
  const project = strOf(fields.find((f) => f.field === 18));
  if (project) out.project = project;
  return out;
}

function decodeGenMetadata(buf: Buffer): { model?: string; display?: string } | null {
  const fields = readFields(buf);
  if (!fields) return null;
  // Model strings live inside the wrapper message (field 1); fall back to the
  // top level for forward compatibility.
  const wrapper = fieldsOf(fields.find((f) => f.field === 1)) ?? fields;
  const model = strOf(wrapper.find((f) => f.field === 19));
  const display = strOf(wrapper.find((f) => f.field === 21));
  return { model, display };
}

function decodeStep(
  buf: Buffer,
  idx: number,
  status: number,
  gens: (i: number) => { model?: string; display?: string } | undefined,
): Record<string, unknown> | null {
  const fields = readFields(buf);
  if (!fields) return null;
  const out: Record<string, unknown> = { type: 'agy_step', idx, status };

  const header = fieldsOf(fields.find((f) => f.field === 5));
  if (header) {
    const created = tsOf(fieldsOf(header.find((f) => f.field === 1)));
    if (created !== undefined) out.createdMs = created;
    const firstUpdate = tsOf(fieldsOf(header.find((f) => f.field === 6)));
    if (firstUpdate !== undefined) out.firstUpdateMs = firstUpdate;
    const done = tsOf(fieldsOf(header.find((f) => f.field === 7)));
    if (done !== undefined) out.doneMs = done;
    const finished = tsOf(fieldsOf(header.find((f) => f.field === 8)));
    if (finished !== undefined) out.finishedMs = finished;

    // usage lives on the generation step header (.9)
    const usageF = header.find((f) => f.field === 9);
    const usage = fieldsOf(usageF);
    if (usage) {
      const u: Record<string, number> = {};
      const input = numOf(usage.find((f) => f.field === 2));
      const output = numOf(usage.find((f) => f.field === 3));
      const reasoning = numOf(usage.find((f) => f.field === 5));
      if (input !== undefined) u.input = input;
      if (output !== undefined) u.output = output;
      if (reasoning !== undefined) u.reasoning = reasoning;
      if (Object.keys(u).length > 0) out.usage = u;
    }

    // lineage: generation ordinal this step belongs to
    const lineage = fieldsOf(header.find((f) => f.field === 20));
    if (lineage) {
      const genOrd = numOf(lineage.find((f) => f.field === 3));
      if (genOrd !== undefined) {
        out.genOrdinal = genOrd;
        const g = gens(genOrd);
        if (g?.model) out.model = g.model;
        if (g?.display) out.modelDisplay = g.display;
      }
    }

    // tool call info on tool-result steps (.4 { 1: call_id, 3: args })
    const callInfo = fieldsOf(header.find((f) => f.field === 4));
    if (callInfo) {
      const callId = strOf(callInfo.find((f) => f.field === 1));
      if (callId) out.callId = callId;
      const args = strOf(callInfo.find((f) => f.field === 3));
      if (args) {
        out.args = args;
        try {
          out.argsJson = JSON.parse(args);
        } catch {
          /* keep raw string */
        }
      }
    }
  }

  // user payload (.19 { 2: text, 9: attachments })
  const userPayload = fields.find((f) => f.field === 19);
  if (userPayload?.bytes) {
    const up = readFields(userPayload.bytes);
    if (up) {
      const text = strOf(up.find((f) => f.field === 2));
      if (text !== undefined) out.text = text;
      const attachments = up.filter((f) => f.field === 9);
      if (attachments.length > 0) {
        const atts: Record<string, unknown>[] = [];
        for (const a of attachments) {
          const af = fieldsOf(a);
          if (!af) continue;
          const mime = strOf(af.find((f) => f.field === 1));
          const pathUrl = strOf(af.find((f) => f.field === 5));
          if (mime || pathUrl) {
            atts.push({ mime, path: fileUrlToPath(pathUrl) });
          }
        }
        if (atts.length > 0) out.attachments = atts;
      }
    }
  }

  // assistant payload (.20 { 1/8: final text, 3: thinking, 7: tool calls })
  const asstPayload = fields.find((f) => f.field === 20);
  if (asstPayload?.bytes) {
    const ap = readFields(asstPayload.bytes);
    if (ap) {
      const finalText = strOf(ap.find((f) => f.field === 8)) ?? strOf(ap.find((f) => f.field === 1));
      if (finalText !== undefined) out.text = finalText;
      const thinking = strOf(ap.find((f) => f.field === 3));
      if (thinking !== undefined) out.thinking = thinking;
      const calls = ap.filter((f) => f.field === 7);
      if (calls.length > 0) {
        const toolCalls: Record<string, unknown>[] = [];
        for (const c of calls) {
          const cf = fieldsOf(c);
          if (!cf) continue;
          const callId = strOf(cf.find((f) => f.field === 1));
          const toolName = strOf(cf.find((f) => f.field === 2));
          const args = strOf(cf.find((f) => f.field === 3));
          if (callId || toolName) {
            const call: Record<string, unknown> = { callId, toolName };
            if (args) {
              call.args = args;
              try {
                call.argsJson = JSON.parse(args);
              } catch {
                /* keep raw string */
              }
            }
            toolCalls.push(call);
          }
        }
        if (toolCalls.length > 0) out.toolCalls = toolCalls;
      }
      const finish = numOf(ap.find((f) => f.field === 12));
      if (finish !== undefined) out.finishEnum = finish;
    }
  }

  // tool result payload (.140)
  const resultPayload = fields.find((f) => f.field === 140);
  if (resultPayload?.bytes) {
    const rp = readFields(resultPayload.bytes);
    if (rp) {
      const meta = kvOf(rp.filter((f) => f.field === 1).length > 0 ? rp : null);
      if (meta) out.resultMeta = meta;
      const outputMsg = fieldsOf(rp.find((f) => f.field === 2));
      if (outputMsg) {
        const text = strOf(outputMsg.find((f) => f.field === 1));
        if (text !== undefined) out.resultText = text;
        const detail = fieldsOf(outputMsg.find((f) => f.field === 3));
        if (detail) {
          const terminal = fieldsOf(detail.find((f) => f.field === 10));
          if (terminal) {
            const term = fieldsOf(terminal.find((f) => f.field === 3));
            if (term) {
              const cmd = strOf(term.find((f) => f.field === 1));
              const cwd = fileUrlToPath(strOf(term.find((f) => f.field === 2)));
              const exit = numOf(term.find((f) => f.field === 3));
              const stdout = strOf(term.find((f) => f.field === 4));
              if (cmd !== undefined || stdout !== undefined || exit !== undefined) {
                out.terminal = { cmd, cwd, exit, stdout };
              }
            }
          }
        }
        const outputFile = strOf(outputMsg.find((f) => f.field === 7));
        if (outputFile) out.outputFile = fileUrlToPath(outputFile);
      }
    }
  }

  // reminder payload (.114 { 1: text, 3: reminder key })
  const reminder = fields.find((f) => f.field === 114);
  if (reminder?.bytes) {
    const rf = readFields(reminder.bytes);
    if (rf) {
      const text = strOf(rf.find((f) => f.field === 1));
      const key = strOf(rf.find((f) => f.field === 3));
      if (text !== undefined) out.text = text;
      if (key !== undefined) out.reminderKey = key;
    }
  }

  // summary payload (.30 { 5: compaction summary text })
  const summary = fields.find((f) => f.field === 30);
  if (summary?.bytes) {
    const sf = readFields(summary.bytes);
    if (sf) {
      const text = strOf(sf.find((f) => f.field === 5));
      if (text !== undefined) out.text = text;
    }
  }

  // error text (.31) — status 6 = cancelled, 7 = error
  const errorText = strOf(fields.find((f) => f.field === 31));
  if (errorText !== undefined) out.errorText = errorText;

  const stepType = numOf(fields.find((f) => f.field === 1));
  if (stepType !== undefined) out.stepType = stepType;
  return out;
}

/** Conversation DBs live here (`~/.gemini/antigravity-cli/conversations`). */
export function defaultAgyConversationsDir(): string {
  const home = process.env.HOME ?? '';
  return home ? path.join(home, '.gemini', 'antigravity-cli', 'conversations') : '';
}
