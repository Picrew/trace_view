// Run after npm run build. Uses an isolated library and Chrome (override CHROME_PATH as needed).
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';

const dir = await mkdtemp(join(tmpdir(), 'trace-workflow-'));
const samples = join(dir, 'samples');
const originalHome = process.env.HOME;

function pair(id, cmd, text, code = 0) {
  const call_id = `call_${id}`;
  const output = `Process exited with code ${code}\nOutput:\n${text}`;
  return [
    { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id, arguments: JSON.stringify({ cmd }) } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id, output } },
  ];
}

const file = join(samples, 'alpha.jsonl');
const other = join(samples, 'bravo.jsonl');
const old = new Date('2022-09-01T09:00:00.000Z');
const render = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const cx = (await readFile('tests/fixtures/codex-basic.jsonl', 'utf8')).trim().split('\n').map(line => JSON.parse(line));
const messages = [...cx.slice(0, 3)];
for (let i = 1; i <= 270; i++) {
  messages.push(...pair(i, 'check ' + i, 'case-' + i, [7, 260].includes(i) ? 1 : 0));
}
const second = structuredClone(cx[2]);
second.payload.content[0].text = 'Verify the latest changes';
messages.push(second, cx[9]);

let browser, server, page;
try {
  process.env.HOME = dir;
  await mkdir(samples);
  await writeFile(file, render(messages));
  const duplicate = structuredClone(cx.slice(0, 4));
  duplicate[0].payload.id = 'new-session-000002';
  await writeFile(other, render(duplicate));
  await utimes(file, old, old);
  await utimes(other, old, new Date(old.getTime() - 6000));
  const { createTraceReviewServer } = await import('../dist/server/index.js');
  server = await createTraceReviewServer({ port: 0, extraDirs: [samples] });
  const base = 'http://127.0.0.1:' + server.port;
  browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
  });
  page = await browser.newPage();
  const exceptions = [];
  page.on('pageerror', e => exceptions.push(String(e)));
  page.setDefaultTimeout(15000);
  const shot = async name => {
    if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, name + '.png') });
  };
  const click = selector => page.click(selector);
  const has = (selector, text) => page.waitForFunction((sel, t) =>
    [...document.querySelectorAll(sel)].some(el => el.textContent.includes(t)), {}, selector, text);
  const press = (selector, text) => page.$$eval(selector, (els, t) => {
    const el = els.find(b => b.textContent === t);
    if (!el || el.disabled || !el.offsetWidth) throw Error('Missing button ' + t);
    el.click();
  }, text);
  const search = async text => {
    await click('.search-box input');
    await page.keyboard.press('Escape');
    await page.type('.search-box input', text);
  };
  await page.setViewport({ width: 1280, height: 840 });
  await page.goto(base);
  await page.waitForSelector('.group-toggle');
  await click('.group-toggle');
  assert.equal((await page.$$('.session-item')).length, 1);
  await click('.group-toggle');
  await page.type('.library-search input', '#000002');
  await has('.session-row', '#000002');
  assert.equal((await page.$$('.session-item')).length, 1);
  await page.keyboard.press('Enter');
  await has('.statusbar', 'bravo.jsonl');
  await click('.app-name');
  await click('.clear-query');
  await click('[aria-label="Library filters"]');
  await page.select('[aria-label="Model"]', 'gpt-5.6-sol');
  await page.select('[aria-label="Updated"]', 'today');
  await page.waitForSelector('.library-empty');
  await click('.library-empty button');
  await page.focus('.library-resize');
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.$eval('.library', el => el.offsetWidth), 342);
  await page.hover('.session-item');
  await click('.star-btn');
  await press('.library-scopes button', 'Favorites');
  assert.equal((await page.$$('.session-item')).length, 1);
  await click('.session-item');
  await has('.statusbar', 'alpha.jsonl');
  assert.equal(await page.$eval('.trajectory', el => el.scrollTop), 0);
  await press('.run-jumps > button', 'First error');
  await has('.tool-output', 'case-7');
  await press('.run-jumps > button', 'Final answer');
  await has('.message-row.selected', 'Added the toggle');
  await press('.run-jumps > button', 'First prompt');
  await has('.message-row.selected', 'Add a dark mode');
  await click('.prompts-btn');
  await page.keyboard.type('Verify');
  await page.keyboard.press('Enter');
  await has('.message-row.selected', 'Verify the latest');
  await page.waitForSelector('.prompt-directory[open]', { hidden: true });
  await click('.timeline-label');
  await page.waitForSelector('.timeline-stage', { hidden: true });
  await click('.app-name');
  await page.reload();
  await has('.resume', 'dark mode');
  assert.equal(await page.$eval('.library', el => el.offsetWidth), 342);
  await page.waitForSelector('.home-favorites button');
  await shot('home');
  await click('.resume');
  await has('.message-row.selected', 'Verify the latest');
  assert.equal(await page.$('.timeline-stage'), null);
  await click('.timeline-label');
  console.log('PASS library filters, groups, width, favorite, history, prompt directory, jumps, resume after reload');

  const appended = structuredClone(cx[9]);
  appended.payload.content[0].text = 'Newly appended result';
  await appendFile(file, render([appended]));
  await utimes(file, old, old);
  await click('[aria-label="Rescan session directories"]');
  await has('.statusbar', '545 events');
  await has('.message-row.selected', 'Verify the latest');
  await has('.message-row', 'Newly appended result');
  await press('.filter-chip', 'Errors');
  await search('case-');
  await has('.search-nav-count', '1/2');
  await has('.search-hidden-btn', '+268');
  await click('[aria-label="Next match"]');
  await has('.search-nav-count', '2/2');
  await has('.active-match .tool-output', 'case-260');
  assert.equal(await page.$eval('.filter-chip.on', el => el.textContent), 'Errors');
  await shot('scoped');
  await click('.search-hidden-btn');
  await has('.search-nav-count', '260/270');
  await click('.search-nav-count');
  await has('.search-pages', '251–270');
  await click('.search-pages button:first-child');
  await has('.search-pages', '201–250');
  await click('.search-result');
  await has('.search-nav-count', '201/270');
  await has('.active-match .tool-output', 'case-201');
  await click('[aria-label="Previous match"]');
  await has('.search-nav-count', '200/270');
  await click('[aria-label="Next match"]');
  await has('.search-nav-count', '201/270');
  console.log('PASS 270 matches, scoped errors, explicit wider search, page selection and stepping across 200');

  await click('.search-box input');
  await page.keyboard.press('Escape');
  await has('.filter-chip.on', 'Errors');
  await press('.filter-chip', 'All');
  await rename(file, file + '.away');
  await search('temporarily-missing');
  await has('.search-box .read-error', 'Source unavailable');
  assert.equal(await page.$('.search-empty'), null);
  await rename(file + '.away', file);
  await press('.read-error button', 'Retry');
  await has('.search-nav-count', '0/0');
  await click('.search-box input');
  await page.keyboard.press('Escape');
  await press('.run-jumps > button', 'First prompt');
  await has('.message-row.selected', 'dark mode');
  await writeFile(file, render(messages.slice(0, 3)).replace('Add a dark mode', 'Replacement example'));
  await utimes(file, old, old);
  await click('.message-row.user');
  await has('.inspector .read-error', 'changed on disk');
  assert.equal(await page.$('.raw-json'), null);
  await search('Replacement');
  await has('.search-box .read-error', 'changed on disk');
  await shot('conflict');
  await press('.search-box .read-error button', 'Reload session');
  await has('.message-row.user', 'Replacement example');
  await has('.search-nav-count', '1/1');
  assert.equal(await page.$('.inspector'), null);
  assert.deepEqual(exceptions, []);
  console.log('PASS missing source, retry, version conflicts, rescan, selection invalidation and search after reload');
} catch (error) {
  if (page && process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, 'workflow-failed.png') });
  throw error;
} finally {
  await browser?.close();
  server?.close();
  server?.server.closeAllConnections();
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  await rm(dir, { recursive: true, force: true });
}
