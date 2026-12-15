import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { Readable } from 'node:stream';
import type { HarborImportResult, SessionSummary } from '../core/schema.js';
import { fields, harborDocument, isStep, type HarborHeader } from '../core/adapters/harbor.js';
import { runIdFor } from '../core/util.js';

// JSONL is streamed. Only an individual JSON document or line has to fit in memory.
const MAX_RECORD = 64 * 1024 * 1024;
async function* records(input: Readable, jsonl: boolean) {
  let pending = '';
  let line = 0;
  let oversized = false;
  for await (const chunk of input.setEncoding('utf8')) {
    const pieces = jsonl ? (chunk as string).split('\n') : [chunk as string];
    for (const [i, part] of pieces.entries()) {
      if (i > 0) {
        yield { line: ++line, raw: pending, oversized };
        pending = '';
        oversized = false;
      }
      if (pending.length + part.length > MAX_RECORD) oversized = true;
      if (!oversized) pending += part;
    }
  }
  yield { line: line + 1, raw: pending, oversized };
}

function summary(filePath: string, header: HarborHeader, size: number): SessionSummary {
  const { title, project, harbor, model, startedAt } = header;
  return {
    id: runIdFor('harbor', filePath), provider: 'harbor', live: false, harbor,
    title, project, models: model ? [model] : [], startedAt,
    filePath, fileName: harbor.fileName, fileSizeBytes: size, mtimeMs: header.importedAt,
  };
}

/** Offline copies are independent of directory scans and of the rebuildable session cache. */
export class HarborLibrary {
  private readonly dir = path.join(os.homedir(), '.trace-review', 'harbor');
  readonly sessions = new Map<string, SessionSummary>();
  readonly ready = this.restore();

  private async restore(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      // Imports are optional. A missing or inaccessible folder must not affect local sessions.
      return;
    }
    for (const name of names) {
      if (!/^[a-f0-9]{64}\.trace$/.test(name)) continue;
      const file = path.join(this.dir, name);
      try {
        const input = createReadStream(file, { highWaterMark: 4096 });
        for await (const { raw } of records(input, true)) {
          const header = JSON.parse(raw) as HarborHeader;
          const s = summary(file, header, (await stat(file)).size);
          this.sessions.set(s.id, s);
          break; // the library needs only the first line
        }
      } catch { /* An unreadable copy does not prevent loading the rest of the library. */ }
    }
  }

  private async save(value: unknown, importedAt: number, record: number | undefined, report: HarborImportResult) {
    const { header, steps } = harborDocument(value, report.fileName, importedAt, record);
    const hash = createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const file = path.join(this.dir, hash + '.trace');
    const id = runIdFor('harbor', file);
    if (!this.sessions.has(id)) {
      // Keep each unmodified step on its own line for lazy raw lookup and full-text search.
      const data = [JSON.stringify(header), ...steps.map(step => JSON.stringify(step))].join('\n') + '\n';
      const tmp = path.join(this.dir, randomUUID() + '.tmp');
      try {
        await writeFile(tmp, data, { mode: 0o600, flag: 'wx' });
        await link(tmp, file);
        const st = await stat(file);
        this.sessions.set(id, summary(file, header, st.size));
        if (!report.imported) report.firstId = id;
        report.imported++;
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      } finally {
        await unlink(tmp).catch(() => {});
      }
    }
    report.firstId ??= id;
    report.duplicates++;
  }

  async import(name: string, input?: Readable): Promise<HarborImportResult> {
    const fileName = path.basename(name);
    const importedAt = Date.now();
    const report: HarborImportResult = { fileName, imported: 0, duplicates: 0, skipped: 0, issues: [] };
    const skip = (message: string) => {
      report.skipped++;
      if (report.issues.length < 5) report.issues.push(message);
    };
    const add = async (value: unknown, record?: number) => {
      try {
        await this.save(value, importedAt, record, report);
        const root = fields(fields(value).trajectory ?? value);
        if (Array.isArray(root.subagent_trajectories)) {
          for (const child of root.subagent_trajectories) await add(child, record);
        }
      } catch (e) {
        skip((record ? `#${record} · ` : '') + (e as Error).message);
      }
    };
    try {
      if (!/\.jsonl?$/i.test(fileName)) throw new Error('Choose a .json or .jsonl file.');
      if (!input && !(await stat(name)).isFile()) throw new Error('Choose a file, not a folder.');
      await this.ready;
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      const jsonl = /\.jsonl$/i.test(fileName);
      let steps: unknown[] = [];
      let stepChars = 0;
      let stepStart = 1;
      const flushSteps = async () => {
        if (!steps.length) return;
        if (stepChars > MAX_RECORD) skip(`Line ${stepStart} · Step sequence exceeds 64M characters.`);
        else await add(steps, stepStart);
        steps = [];
        stepChars = 0;
      };
      for await (const { line, raw, oversized } of records(input ?? createReadStream(name), jsonl)) {
        if (oversized) {
          skip(`#${line} · Record exceeds 64M characters. Split into JSONL records.`);
          continue;
        }
        if (!raw.trim()) continue;
        let value: unknown;
        try { value = JSON.parse(raw.trim()); } catch {
          skip(jsonl ? `Line ${line} · Invalid JSON` : 'Invalid JSON. For one rollout per line, choose a .jsonl file.');
          continue;
        }
        if (jsonl && isStep(value)) {
          if (fields(value).step_id === 1) await flushSteps();
          if (!steps.length) stepStart = line;
          stepChars += raw.length;
          if (stepChars <= MAX_RECORD) steps.push(value);
          continue;
        }
        await flushSteps();
        const batch = Array.isArray(value) ? value : fields(value).trajectories;
        if (Array.isArray(batch) && !isStep(batch[0])) {
          for (const [index, item] of batch.entries()) await add(item, index + 1);
        } else {
          await add(value, jsonl ? line : undefined);
        }
      }
      await flushSteps();
      if (!report.imported && !report.duplicates && !report.skipped) skip('No rollout records in this file.');
    } catch (e) {
      skip((e as Error).message);
    }
    return report;
  }

  async remove(id: string): Promise<void> {
    await this.ready;
    const session = this.sessions.get(id);
    if (!session) return;
    await unlink(session.filePath);
    this.sessions.delete(id);
  }
}
