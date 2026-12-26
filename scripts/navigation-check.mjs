// Run after npm run build. Uses an isolated library and Chrome (override CHROME_PATH as needed).
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';

const dir = await mkdtemp(join(tmpdir(), 'trace-navigation-'));
const samples = join(dir, 'samples');
const originalHome = process.env.HOME;
const command = 'npm test -- auth.refresh';

function pair(id, cmd, text, code = 0) {
  const call_id = `call_${id}`;
  const output = `Process exited with code ${code}\nOutput:\n${text}`;
  return [
    { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id, arguments: JSON.stringify({ cmd }) } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id, output } },
  ];
}

async function fixtures() {
  await mkdir(samples);
  const cx = (await readFile('tests/fixtures/codex-basic.jsonl', 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const rows = [
    ...cx.slice(0, 3), ...pair('bad', command, 'Expected 200 received 401', 1), cx[9],
    ...pair('good', command, '13 passed'), cx[9],
  ];
  for (let i = 0; i < 1000; i++) rows.push(...pair(i, `task ${i}`, `Checked node-${i}.ts`));
  rows.push(cx[11], ...pair('long', 'read log', 'x'.repeat(64000) + 'TAILMARK'), cx[9]);
  for (const [name, data] of [['large', rows], ['small', cx]]) {
    const file = join(samples, name + '.jsonl');
    await writeFile(file, data.map(row => JSON.stringify(row)).join('\n') + '\n');
    await utimes(file, new Date(0), new Date(0));
  }
}

let browser, server, page;
try {
  process.env.HOME = dir;
  await fixtures();
  const { createTraceReviewServer } = await import('../dist/server/index.js');
  server = await createTraceReviewServer({ port: 0, extraDirs: [samples] });
  const base = `http://127.0.0.1:${server.port}`;
  const { sessions } = await (await fetch(base + '/api/library')).json();
  assert.equal(sessions.length, 2);
  browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
  });
  page = await browser.newPage();
  const exceptions = [];
  page.on('pageerror', error => exceptions.push(String(error)));
  page.setDefaultTimeout(6000);
  const open = async name => {
    const file = name + '.jsonl';
    const { id } = sessions.find(s => s.fileName === file);
    await page.evaluate(id => { location.hash = 'run=' + encodeURIComponent(id); }, id);
    await page.waitForFunction(file => document.querySelector('.statusbar')?.textContent.includes(file), {}, file);
  };
  const chip = label => page.$$eval('.filter-chip', (buttons, label) => {
    const button = buttons.find(b => b.textContent === label);
    if (!button?.offsetWidth) throw Error('Filter not visible: ' + label);
    button.click();
  }, label);
  const visible = async (selector, text) => {
    await page.waitForFunction((selector, text) => {
      const rect = document.querySelector('.trajectory')?.getBoundingClientRect();
      return [...document.querySelectorAll(selector)].some(el => {
        const pos = el.getBoundingClientRect();
        return el.textContent.includes(text) && pos.top >= rect.top - 1 && pos.bottom <= rect.bottom + 1 && pos.height;
      });
    }, {}, selector, text);
  };
  const search = async text => {
    await page.click('.search-box input');
    await page.keyboard.press('Escape');
    await page.type('.search-box input', text);
    await visible('.match-excerpt mark', text);
    await page.waitForSelector('.search-results', { hidden: true });
  };
  const capture = async name => {
    if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, name + '.png') });
  };

  await page.setViewport({ width: 1280, height: 840 });
  await page.goto(base);
  await open('large');
  await chip('Errors');
  await visible('.tool-summary', command);
  await page.click('.stat.bad');
  await visible('.tool-output', 'Expected 200 received 401');
  assert.match(await page.$eval('.tool-meta', el => el.textContent), /exit\s*1/);
  assert.equal(await page.$('.inspector'), null);
  await capture('error');
  await page.click('.tool-context:last-of-type');
  await visible('.tool-output', '13 passed');
  await chip('Restore filters');
  await visible('.tool-output', 'Expected 200 received 401');
  await page.click('.tool-context');
  await page.waitForSelector('.aggregate-header');
  await chip('Restore filters');
  await visible('.tool-output', 'Expected 200 received 401');
  console.log('PASS error command, output, exit status, later success and return');

  await page.setViewport({ width: 960, height: 600 });
  await page.click('.tool-inspect-btn');
  await page.waitForSelector('.raw-json');
  await capture('compact');
  assert.ok(await page.$eval('.main', el => el.clientWidth >= 550));
  for (const selector of ['.main', '.timeline-toolbar', '.filter-bar', '.filter-chips', '.run-stats']) {
    assert.ok(await page.$eval(selector, el => el.scrollWidth <= el.clientWidth + 1), selector);
  }
  await page.click('[aria-label="Close inspector"]');
  assert.ok(await page.$eval('.tool-inspect-btn', el => document.activeElement === el));
  await chip('All');
  await chip('User');
  await page.click('.timeline-canvas', { offset: { x: 160, y: 25 } });
  await visible('.boundary-row.selected', 'Request 1');
  await chip('Restore filters');
  await page.waitForSelector('.boundary-row', { hidden: true });
  await page.click('.files-btn');
  await page.click('.file-row');
  await page.waitForSelector('.file-change-row.selected');
  assert.equal(await page.$('.files-panel .diffstat'), null);
  await capture('files');
  await chip('Restore filters');
  await page.waitForSelector('.message-row.user');
  assert.equal(await page.$('.file-change-row'), null);
  await page.click('[aria-label="Close files"]');
  console.log('PASS compact layout, focus return, filtered file jump and restore');

  // Searches stay in the current scope. Clearing User explicitly allows tool matches.
  await page.type('.search-box input', 'node-350.ts');
  await page.waitForSelector('.search-empty');
  assert.equal(await page.$eval('.filter-chip.on', el => el.textContent), 'User');
  await page.click('.search-hidden-btn');
  await visible('.match-excerpt mark', 'node-350.ts');
  await visible('.aggregate-body .tool-output', 'node-350.ts');
  const mounted = await page.$$eval('.aggregate-body .tool-header', els => els.length);
  assert.ok(mounted > 0 && mounted < 60);
  await capture('group');
  await page.keyboard.press('Enter');
  await visible('.aggregate-body .tool-output', 'node-350.ts');
  await page.waitForFunction(() => document.querySelector('.search-nav-count')?.textContent === '1/1');
  console.log(`PASS group child visible, ${mounted} of 1000 tools mounted`);

  await open('small');
  await open('large');
  await page.waitForSelector('.search-nav-count');
  await visible('.aggregate-body .tool-output', 'node-350.ts');
  await page.$eval('.trajectory', el => { el.scrollTop += 850; });
  await page.waitForFunction(() => !document.querySelector('.match-excerpt'));
  const firstVisible = () => page.evaluate(() => {
    const top = document.querySelector('.trajectory').getBoundingClientRect().top;
    const item = [...document.querySelectorAll('.tool-header')].find(el => el.getBoundingClientRect().bottom > top);
    return [item.querySelector('.tool-summary').textContent, Math.round(item.getBoundingClientRect().top - top)];
  });
  const anchor = await firstVisible();
  await open('small');
  await open('large');
  await page.waitForSelector('.search-nav-count');
  assert.deepEqual(await firstVisible(), anchor);
  console.log('PASS manual scroll restored to', anchor);
  await search('TAILMARK');
  assert.match(await page.$eval('.match-excerpt', el => el.textContent), /Raw match/);
  assert.ok(await page.$eval('.search-box input', el =>
    el.getBoundingClientRect().right <= document.querySelector('.search-nav').getBoundingClientRect().left));
  await capture('raw');
  await page.click('.match-excerpt .tool-context');
  await page.waitForSelector('.raw-json');
  await page.click('.library-toggle');
  await page.waitForSelector('.session-item', { visible: true });
  await page.click('.library-shade', { offset: { x: 500, y: 120 } });
  await page.click('[aria-label="Close inspector"]');
  await chip('More');
  await chip('Bash');
  await chip('Less');
  await chip('Bash');
  await search('auth.refresh');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('.search-nav-count')?.textContent === '2/2');
  await visible('.active-match .tool-output', '13 passed');
  await open('small');
  await open('large');
  await page.waitForFunction(() => document.querySelector('.search-nav-count')?.textContent === '2/2');
  await visible('.active-match .tool-output', '13 passed');
  await page.click('.search-box input');
  await page.keyboard.press('Escape');
  await page.type('.search-box input', 'no-such-result-42');
  await page.waitForSelector('.search-empty');
  await page.waitForFunction(() => !document.querySelector('.search-spinner'));
  assert.equal(await page.$eval('.search-empty', el => el.textContent), 'No matches.');
  assert.deepEqual(exceptions, []);
  console.log('PASS session return, expanded row, raw excerpt and non-overlapping search controls');
} catch (error) {
  if (page && process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, 'failed.png') });
  throw error;
} finally {
  await browser?.close();
  server?.close();
  server?.server.closeAllConnections();
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  await rm(dir, { recursive: true, force: true });
}
