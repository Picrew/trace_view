// Run after npm run build. All files and copies live in a disposable home.
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import puppeteer from 'puppeteer-core';

const home = await mkdtemp(join(tmpdir(), 'harbor-ui-'));
const previous = process.env.HOME;
const file = join(home, 'trajectory.json');
const batch = join(home, 'rollouts.jsonl');
const fixture = {
  schema_version: 'ATIF-v1.7', session_id: 'research-42', agent: { name: 'Analyst', model_name: 'demo-model' },
  steps: [
    { step_id: 1, source: 'user', message: 'Find the March revenue total and check it against the ledger.' },
    { step_id: 2, source: 'agent', message: 'I’ll read the ledger.', reasoning_content: 'Use the March entries only.',
      timestamp: '2026-10-06T09:12:06Z',
      tool_calls: [{ tool_call_id: 'c1', function_name: 'read_file', arguments: { path: 'ledger.csv' } }],
      observation: { results: [{ source_call_id: 'c1', content: 'March,1250\nApril,980' }] } },
    { step_id: 3, source: 'agent', message: 'March revenue was **$1,250**.', timestamp: '2026-10-06T09:12:14Z' },
  ],
  final_metrics: { total_prompt_tokens: 2400, total_completion_tokens: 120 },
};
const rows = [0, 1].map(reward => JSON.stringify({
  example_id: reward, reward, info: { task_name: 'Monthly revenue · sample ' + (reward + 1) },
  prompt: [{ role: 'user', content: 'Check the monthly balance.' }],
  completion: [{ role: 'assistant', content: 'Summary ' + reward }],
}));
let browser, server, page;
const shot = async name => {
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, name + '.png') });
};
try {
  process.env.HOME = home;
  await writeFile(file, JSON.stringify(fixture, null, 2));
  await writeFile(batch, [rows[0], 'broken', rows[1]].join('\n'));
  const { createTraceReviewServer } = await import('../dist/server/index.js');
  server = await createTraceReviewServer({ port: 0 });
  browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
  });
  page = await browser.newPage();
  page.setDefaultTimeout(7500);
  const errors = [];
  const streams = [];
  page.on('pageerror', err => errors.push(String(err)));
  page.on('request', req => { if (req.url().includes('/stream?')) streams.push(req.url()); });
  // Exercise Copy without touching the user's clipboard.
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async value => { window.lastCopy = value; } } });
  });
  await page.setViewport({ width: 1280, height: 840 });
  await page.goto('http://127.0.0.1:' + server.port);
  const toggle = '.library-actions button[aria-expanded]';
  const entry = '.provider-chips [aria-label="Import Harbor rollouts"]';
  await page.waitForSelector(entry, { visible: true });
  assert.match(await page.$eval(entry, el => el.textContent), /Harbor.*Import/);
  assert.equal(await page.$('.import-box'), null);
  assert.equal(await page.$('.provider-chip.provider-harbor'), null);
  assert.equal(await page.$('.session-item'), null);
  await shot('choose');
  const dialog = 'dialog.harbor-guide[open]';
  const choose = dialog + ' .guide-choose';
  await page.click(entry);
  await page.waitForSelector(dialog, { visible: true });
  assert.match(await page.$eval(dialog, el => el.textContent), /result.json.*agent\/trajectory.json/);
  await shot('guide');
  const samples = ['agent/trajectory.json', 'trajectory.native.json', 'rollouts.jsonl'];
  for (const [index, fileName] of samples.entries()) {
    await page.click(`${dialog} .guide-examples button:nth-child(${index + 1})`);
    const sample = await readFile(join('docs/harbor', fileName), 'utf8');
    assert.equal(await page.$eval(dialog + ' pre', el => el.textContent), sample.trimEnd());
    await page.click(dialog + ' .copy-btn');
    assert.equal(await page.evaluate(() => window.lastCopy), sample);
  }
  await shot('guide-jsonl');
  assert.equal(await page.$('.session-item'), null);
  await page.keyboard.press('Escape');
  await page.waitForSelector(dialog, { hidden: true });
  assert.equal(await page.$eval(entry, el => el === document.activeElement), true);
  await page.click(entry);
  await page.click('[aria-label="Close import guide"]');
  assert.equal(await page.$(dialog), null);
  await page.click(entry);
  const picking = page.waitForFileChooser();
  await page.click(choose);
  const chooser = await picking;
  assert.equal(chooser.isMultiple(), true);
  await chooser.accept([file, batch]);
  await page.waitForSelector('.tool-header');
  await page.waitForSelector('.harbor-issue');
  assert.equal(await page.$(dialog), null);
  assert.match(await page.$eval('.harbor-report', el => el.textContent), /3 added.*1 skipped.*Line 2/);
  assert.equal(await page.$$eval('.session-item', els => els.length), 3);
  assert.equal(await page.$('.live-badge'), null);
  assert.equal(await page.$('.live-dot'), null);
  await page.click('.timeline-canvas', { offset: { x: 61, y: 45 } });
  await page.waitForSelector('.tool-header[aria-expanded="true"]');
  await page.waitForSelector('.tool-output');
  await shot('rollouts');
  await page.click('.tool-inspect-btn:last-child');
  await page.waitForSelector('.raw-json');
  await page.setViewport({ width: 960, height: 600 });
  await page.click('[aria-label="Close inspector"]');
  await page.waitForSelector('.session-item', { visible: true });
  await shot('narrow');
  console.log('PASS multiple files, partial success, raw step, offline mode, compact layout');
  assert.equal(await page.$eval('.provider-chip.provider-harbor .chip-count', el => el.textContent), '3');
  await page.click(entry);
  await page.waitForSelector(dialog, { visible: true });
  await shot('guide-compact');
  const repeat = page.waitForFileChooser();
  await page.click(choose);
  await (await repeat).cancel();
  assert(await page.$(dialog));
  await page.setViewport({ width: 400, height: 440 });
  await page.waitForFunction(() => {
    const d = document.querySelector('dialog[open]');
    const btn = d.querySelector('.guide-choose').getBoundingClientRect();
    const body = d.querySelector('.guide-body');
    return btn.bottom <= innerHeight && btn.right <= innerWidth && body.scrollWidth <= body.clientWidth;
  });
  await shot('guide-small');
  await page.setViewport({ width: 960, height: 600 });
  console.log('PASS offline guide, example previews, copy, keyboard dismissal, focus return, cancel and small viewport');
  assert.equal(await page.$eval('.provider-chip.provider-harbor', el => el.ariaPressed), 'true');
  const drop = (target, json) => page.$eval(target, (el, json) => {
    const data = new DataTransfer();
    data.items.add(new File([json], 'renamed.json'));
    el.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: data }));
  }, json);
  await drop(dialog, JSON.stringify(fixture));
  await page.waitForFunction(() => document.querySelector('.harbor-report')?.textContent.includes('1 already here'));
  assert.equal(await page.$(dialog), null);
  await page.click('[aria-label="Dismiss import results"]');
  await drop('.harbor-import', JSON.stringify(fixture));
  await page.waitForFunction(() => document.querySelector('.harbor-report')?.textContent.includes('1 already here'));
  await page.click('[aria-label="Dismiss import results"]');
  assert.equal(await page.$('.harbor-report'), null);
  await page.reload();
  await page.waitForSelector('.tool-header');
  await page.click('.provider-chip.provider-harbor');
  await page.type('[aria-label="Search sessions"]', 'sample 1');
  await page.waitForFunction(() => document.querySelectorAll('.session-item').length === 1);
  await page.click('.session-item');
  await page.waitForSelector('.run-header .harbor-reward');
  assert.equal(await page.$eval('.run-header .harbor-reward', el => el.textContent), 'Reward 0');
  await page.click('.harbor-selection button');
  await page.click('.harbor-selection .danger');
  await page.waitForFunction(() => document.querySelectorAll('.session-item').length === 2);
  assert.equal(await page.$('.run-header'), null);
  assert.equal(await readFile(batch, 'utf8'), [rows[0], 'broken', rows[1]].join('\n'));
  await page.click('.session-item');
  await page.waitForSelector('.run-header');
  await page.click('.harbor-selection button');
  assert.equal(await page.$$eval('.harbor-selection .danger', buttons => buttons.length), 2);
  await page.click('.harbor-selection .danger');
  await page.waitForFunction(() => document.querySelectorAll('.session-item').length === 1);
  assert.equal(await page.$('.harbor-selection .danger'), null);
  await page.click('.harbor-selection button');
  await page.click('.harbor-selection .danger');
  await page.waitForFunction(() => !document.querySelector('.session-item'));
  assert.equal(await readFile(file, 'utf8'), JSON.stringify(fixture, null, 2));
  assert.deepEqual(streams, []);
  assert.match(await page.$eval(entry, el => el.textContent), /Harbor.*Import/);
  console.log('PASS repeat picker, cancel, drop, dedupe, reload, scoped removal and empty Harbor entry');

  const pathInput = '.import-path input';
  await page.click(toggle);
  await page.waitForSelector(pathInput);
  assert.equal(await page.$('.import-box .harbor-drop'), null);
  assert.equal(await page.$eval(pathInput, el => el === document.activeElement), true);
  await page.keyboard.press('Escape');
  assert.equal(await page.$('.import-box'), null);
  assert.equal(await page.$eval(toggle, el => el === document.activeElement), true);

  await page.click(toggle);
  await page.type(pathInput, join(home, 'missing.jsonl'));
  await page.keyboard.press('Enter');
  await page.waitForSelector('.import-error');
  await page.$eval(pathInput, el => el.select());
  await page.keyboard.type(resolve('tests/fixtures/claude-basic.jsonl'));
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('.run-provider')?.textContent === 'Claude Code');
  await page.click('.provider-chip.provider-claude-code');
  await page.type('[aria-label="Search sessions"]', 'no-match');
  await page.click(toggle);
  await page.type(pathInput, resolve('tests/fixtures/codex-basic.jsonl'));
  await page.click('.import-path button');
  await page.waitForFunction(() => document.querySelector('.run-provider')?.textContent === 'Codex');
  await page.waitForSelector('.session-item.active .provider-codex');
  assert.equal(await page.$$eval('.session-item', els => els.length), 2);
  assert.equal(await page.$('.provider-chip.provider-harbor'), null);
  assert.equal(await page.$eval('[aria-label="Search sessions"]', el => el.value), '');
  assert.deepEqual(errors, []);
  console.log('PASS universal +, keyboard, failed import retry, Claude Code and Codex with previous filters cleared');
} catch (err) {
  if (page) await shot('failure');
  throw err;
} finally {
  await browser?.close();
  server?.close();
  server?.server.closeAllConnections();
  if (previous === undefined) delete process.env.HOME;
  else process.env.HOME = previous;
  await rm(home, { recursive: true, force: true });
}
