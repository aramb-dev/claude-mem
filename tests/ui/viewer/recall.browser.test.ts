import { expect, it } from 'bun:test';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { ModeManager } from '../../../src/services/domain/ModeManager';
import { SessionSearch } from '../../../src/services/sqlite/SessionSearch';
import { SessionStore } from '../../../src/services/sqlite/SessionStore';
import type { DatabaseManager } from '../../../src/services/worker/DatabaseManager';
import { FormattingService } from '../../../src/services/worker/FormattingService';
import { SearchManager } from '../../../src/services/worker/SearchManager';
import { TimelineService } from '../../../src/services/worker/TimelineService';
import { StandingRoutes } from '../../../src/services/worker/http/routes/StandingRoutes';
import { seedHistory } from '../../evals/memory-recall/history';
import {
  chromeExecutablePath, compileBrowserFixture, connectToPage, failOnCiWithoutChrome, launchChrome,
  readViewerTemplateHtml, UNTHROTTLED_TIMER_FLAGS, withTimeout, type DevToolsPage, type OwnedChrome,
} from '../../helpers/chrome-devtools';

failOnCiWithoutChrome('CI requires Chrome for the Recall page checks.');

// The real App, the real recall routes and a real SQLite history: a developer comes back to a project, settles a
// replaced decision, follows a question to the decision that holds, and corrects it, by mouse and by keyboard.
const bundle = () => compileBrowserFixture(`
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import { App } from './src/ui/viewer/App';
  import { setStoredWelcomeDismissed } from './src/ui/viewer/components/WelcomeCard';
  setStoredWelcomeDismissed(true);
  createRoot(document.getElementById('root')).render(<App />);
  fetch('/ready');
`);

async function openRecall(width: number, hash: string, options: { routes?: boolean } = {}) {
  ModeManager.getInstance().loadMode('code');
  const store = new SessionStore(':memory:');
  const { idByKey } = seedHistory(store, { filler: 60 });
  const search = new SearchManager(new SessionSearch(store.db), store, null, new FormattingService(), new TimelineService());
  const db = { getSessionStore: () => store, getConnection: () => store.db, getCloudSync: () => null, getChromaSync: () => null } as unknown as DatabaseManager;
  const app = express();
  let markReady!: () => void;
  const ready = new Promise<void>(resolve => { markReady = resolve; });
  const script = bundle();
  app.use(express.json());
  app.get('/', (_request, response) => { response.type('html').send(readViewerTemplateHtml()); });
  app.get('/viewer-bundle.js', (_request, response) => { response.type('application/javascript').send(script); });
  app.get('/ready', (_request, response) => { markReady(); response.send('ready'); });
  app.get('/stream', (_request, response) => {
    response.type('text/event-stream').write(`data: ${JSON.stringify({ type: 'initial_load', projects: ['ledger-api', 'ledger-web'] })}\n\n`);
  });
  app.get('/api/projects', (_request, response) => { response.json({ projects: ['ledger-api', 'ledger-web'], sources: ['claude'], projectsBySource: { claude: ['ledger-api', 'ledger-web'] } }); });
  if (options.routes !== false) new StandingRoutes(db, search).setupRoutes(app);
  app.get('/api/memory/{*rest}', (_request, response) => { response.status(404).json({ error: 'Not found' }); });
  app.use((_request, response) => { response.json({ items: [], sessions: [], hasMore: false }); });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/${hash}`;
  const chrome: OwnedChrome = launchChrome(address, { remoteDebugging: true, profilePrefix: 'claude-mem-recall-',
    extraFlags: [...UNTHROTTLED_TIMER_FLAGS, `--window-size=${Math.max(width, 500)},900`] });
  let page: DevToolsPage | undefined;
  const close = async () => { page?.close(); await chrome.close(); server.closeAllConnections(); server.close(); store.close(); };
  try {
    await withTimeout(ready, 30_000, 'Viewer did not become ready');
    page = await connectToPage(chrome, address);
    await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    if (width < 500) await page.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: true });
  } catch (error) { await close(); throw error; }
  const { evaluate, send } = page;
  const until = async (expression: string, what: string) => {
    const deadline = Date.now() + 10_000;
    while (!await evaluate(expression)) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}: ${await evaluate(`document.querySelector('main')?.innerText.slice(0, 600)`)}`);
      await Bun.sleep(25);
    }
  };
  const click = (selector: string, text: string) => evaluate(`(() => { const target = [...document.querySelectorAll(${JSON.stringify(selector)})]
    .find(element => element.textContent.includes(${JSON.stringify(text)})); target.focus(); target.click(); return true; })()`);
  const press = async (key: string) => {
    for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key, code: key });
  };
  return { evaluate, send, until, click, press, close, id: (key: string) => idByKey.get(key)! };
}

const shown = (text: string) => `document.querySelector('main')?.innerText.includes(${JSON.stringify(text)})`;
const focused = `document.activeElement?.textContent ?? ''`;
const OLD = 'Session storage uses Redis with a 24 hour TTL';
const NEW = 'Session storage moved from Redis to a Postgres sessions table';

(chromeExecutablePath ? it : it.skip)('a returning developer settles a replaced decision, takes it back, and finds what holds from a question', async () => {
  const page = await openRecall(1440, '#/recall?project=ledger-api');
  try {
    await page.until(shown('Did these change?'), 'the brief');
    // Answer the question; its row leaves, the focus lands on what was done, and Undo puts the question back.
    const answer = `[aria-label="Yes, it replaced “${OLD}”"]`;
    await page.evaluate(`document.querySelector(${JSON.stringify(answer)}).click()`);
    await page.until(`(${focused}).includes('Marked as replaced.')`, 'the focus on the outcome');
    await page.until(`[...document.querySelectorAll('.recall-struck')].some(line => line.textContent === ${JSON.stringify(OLD)})`, 'the old claim struck through');
    await page.click('.recall-said button', 'Undo');
    await page.until(`!!document.querySelector(${JSON.stringify(answer)})`, 'the question back');
    await page.evaluate(`document.querySelector(${JSON.stringify(answer)}).click()`);
    await page.until(`!document.querySelector(${JSON.stringify(answer)})`, 'the question answered again');

    // Ask in words; the decision that holds comes first, above the one it replaced.
    await page.evaluate(`document.querySelector('.recall input[type="search"]').focus()`);
    await page.send('Input.insertText', { text: 'why did we choose redis for sessions' });
    await page.until(`document.querySelectorAll('.recall-result').length > 1`, 'the answers');
    const titles = await page.evaluate(`[...document.querySelectorAll('.recall-line-title')].map(link => link.textContent)`) as string[];
    expect(titles.indexOf(NEW)).toBeLessThan(titles.findIndex(title => title.includes(OLD)));
    expect(await page.evaluate('location.hash')).toBe('#/recall?q=why+did+we+choose+redis+for+sessions&project=ledger-api');

    // By keyboard: move in the list, open the old one, read why and where it came from, and come back to its row.
    await page.evaluate(`document.querySelector('.recall-line-title').focus()`);
    for (let step = 0; step < titles.length && !(await page.evaluate(focused) as string).includes(OLD); step++) await page.press('ArrowDown');
    expect(await page.evaluate(focused)).toContain(OLD);
    await page.evaluate('document.activeElement.click()');
    await page.until(`document.activeElement?.id === 'recall-dossier-title'`, 'the focus on the open memory');
    const dossier = await page.evaluate(`document.querySelector('.recall-dossier').innerText`) as string;
    for (const text of ['Replaced. What holds now:', NEW, 'Why', 'src/auth/session-store.ts', 'Where it came from', 'What you changed']) expect(dossier).toContain(text);
    expect(await page.evaluate(`document.querySelector('.recall-dossier a[href^="#/sessions/"]') !== null`)).toBe(true);
    await page.press('Escape');
    await page.until(`!document.querySelector('.recall-dossier')`, 'the memory to close');
    expect(await page.evaluate(focused)).toContain(OLD);
  } finally { await page.close(); }
}, 60_000);

(chromeExecutablePath ? it : it.skip)('a correction becomes the version that holds, and marks reach every chosen memory', async () => {
  const page = await openRecall(1440, '#/recall?project=ledger-api&q=rate+limiting');
  try {
    await page.until(`document.querySelectorAll('.recall-result').length > 0`, 'the answers');
    await page.click('.recall-line-title', 'Rate limiting is per API key');
    await page.until(`!!document.querySelector('.recall-acts')`, 'the open memory');
    await page.click('.recall-acts button', 'Correct…');
    await page.until(`document.activeElement?.matches('.recall-form input')`, 'the correction form');
    await page.evaluate(`document.activeElement.select()`);
    await page.send('Input.insertText', { text: 'Rate limiting is per tenant' });
    await page.click('.recall-form button', 'Save the correction');
    await page.until(`document.querySelector('.recall-dossier-title')?.textContent === 'Rate limiting is per tenant'`, 'the new version open');
    await page.until(`[...document.querySelectorAll('.recall-column .recall-struck')].some(line => line.textContent.startsWith('Rate limiting is per API key'))`, 'the old version struck through in the list');

    // Two chosen memories take one mark.
    await page.evaluate(`[...document.querySelectorAll('.recall-choose input')].slice(0, 2).forEach(box => box.click())`);
    await page.until(shown('2 chosen'), 'the count of chosen memories');
    await page.click('.recall-bulk button', 'Pin');
    await page.until(shown('2 memories marked'), 'the outcome');
    await page.until(`document.querySelectorAll('.recall-column .recall-pinned').length >= 1`, 'the pins');
  } finally { await page.close(); }
}, 60_000);

(chromeExecutablePath ? it : it.skip)('a phone reads one memory at a time without sideways scrolling, and an older worker is said to be one', async () => {
  const phone = await openRecall(390, '#/recall?project=ledger-api&q=redis');
  try {
    await phone.until(`document.querySelectorAll('.recall-result').length > 0`, 'the answers');
    const fits = `document.querySelector('main').scrollWidth <= document.querySelector('main').clientWidth`;
    expect(await phone.evaluate(fits)).toBe(true);
    await phone.click('.recall-line-title', 'Redis');
    await phone.until(`!!document.querySelector('.recall-dossier-title')`, 'the open memory');
    expect(await phone.evaluate(`getComputedStyle(document.querySelector('.recall-column')).display`)).toBe('none');
    expect(await phone.evaluate(fits)).toBe(true);
    await phone.click('.recall-close', 'Back to the list');
    await phone.until(`!document.querySelector('.recall-dossier')`, 'the list');
  } finally { await phone.close(); }
  const older = await openRecall(1024, '#/recall?project=ledger-api', { routes: false });
  try { await older.until(shown('This memory worker does not have Recall. Update claude-mem, then restart its worker.'), 'the reason'); }
  finally { await older.close(); }
}, 60_000);
