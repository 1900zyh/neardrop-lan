import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createLanServer } from '../server.js';

// Optional integration check. Supply an installed Playwright module without adding
// a production dependency, e.g. PLAYWRIGHT_MODULE=/path/to/playwright/package.
const require = createRequire(import.meta.url);
const { chromium, webkit } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const engine = process.env.NEARDROP_TEST_ENGINE === 'webkit' ? webkit : chromium;
const browser = await engine.launch(engine === chromium ? { channel: process.env.NEARDROP_TEST_CHANNEL || 'chrome', headless: true } : { headless: true });
const root = await fs.realpath(os.tmpdir());
const dataDir = await fs.mkdtemp(path.join(root, 'neardrop-remember-browser-'));
let server;
let port = 0;
const sessionKey = 'neardrop-session:lobby';
const phoneOptions = { viewport: { width: 390, height: 844 }, isMobile: true, userAgent: 'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1' };
async function start(directory = dataDir) {
  server = await createLanServer({ dataDir: directory, host: '0.0.0.0', port });
  server.listen(port, '0.0.0.0');
  await once(server, 'listening');
  port = server.address().port;
}
async function online(page) {
  try { await page.locator('#connection.online').waitFor({ state: 'attached', timeout: 15000 }); }
  catch (error) { throw new Error('Browser did not connect. ' + (await page.locator('#connection').innerText()) + ' / ' + (await page.locator('#network-banner').innerText()) + ' / ' + (await page.locator('#toast-region').innerText()), { cause: error }); }
}
async function saved(page) { return page.evaluate(key => JSON.parse(localStorage.getItem(key)), sessionKey); }
try {
  await start();
  const address = Object.values(os.networkInterfaces()).flat().find(item => item.family === 'IPv4' && !item.internal && item.address.startsWith('192.168.'))?.address || '127.0.0.1';
  const base = 'http://' + address + ':' + port;
  let context = await browser.newContext(phoneOptions);
  let page = await context.newPage();
  await page.goto(base);
  await online(page);
  const original = await saved(page);
  assert.ok(original.token && original.serverId);
  const host = await browser.newContext();
  const desktop = await host.newPage();
  await desktop.goto('http://127.0.0.1:' + port);
  await online(desktop);
  const hostSession = await saved(desktop);
  async function knownDevices() {
    const response = await desktop.request.get('http://127.0.0.1:' + port + '/api/devices', { headers: { Authorization: 'Bearer ' + hostSession.token } });
    assert.equal(response.status(), 200);
    return (await response.json()).devices;
  }
  assert.ok((await knownDevices()).some(item => item.id === original.client.id));
  const content = Buffer.from('手机长期身份与文件传输验证\n'.repeat(8000));
  await page.locator('#file-input').setInputFiles({ name: 'remembered-phone.txt', mimeType: 'text/plain', buffer: content });
  const readyFile = desktop.locator('a[download="remembered-phone.txt"]');
  await readyFile.waitFor({ state: 'attached' });
  const fileLink = await readyFile.getAttribute('href');
  const received = await desktop.request.get('http://127.0.0.1:' + port + fileLink);
  assert.equal(received.status(), 200);
  assert.deepEqual(await received.body(), content);
  console.log('PASS remembered mobile upload and computer download retain identical bytes.');
  const state = await context.storageState();
  await context.close();
  context = await browser.newContext({ ...phoneOptions, storageState: state });
  page = await context.newPage();
  await page.goto(base);
  await online(page);
  assert.deepEqual(await saved(page), original);
  console.log('PASS closed and reopened mobile browser retained the same identity.');
  await context.setOffline(true);
  await page.waitForTimeout(300);
  assert.deepEqual(await saved(page), original);
  await context.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await online(page);
  assert.equal((await saved(page)).token, original.token);
  console.log('PASS temporary network loss retained and restored the phone.');
  await server.shutdown();
  await start();
  await page.reload();
  await online(page);
  assert.deepEqual(await saved(page), original);
  console.log('PASS server restart retained computer and phone identity.');
  const rememberedState = await context.storageState();
  await context.close();
  await server.shutdown();
  await start();
  await desktop.reload();
  await online(desktop);
  const remembered = (await knownDevices()).find(item => item.id === original.client.id);
  assert.ok(remembered && remembered.mobile && !remembered.online && remembered.lastSeen);
  await desktop.locator('#manage-devices-button').click();
  await desktop.locator('#remembered-devices').getByText(original.client.name, { exact: true }).waitFor();
  assert.match(await desktop.locator('#remembered-devices').innerText(), /离线/);
  if (process.env.NEARDROP_SCREENSHOT_DIR) {
    await fs.mkdir(process.env.NEARDROP_SCREENSHOT_DIR, { recursive: true });
    await desktop.screenshot({ path: path.join(process.env.NEARDROP_SCREENSHOT_DIR, 'remembered-devices-desktop.png') });
  }
  await desktop.locator('#remembered-dialog .close-dialog').click();
  context = await browser.newContext({ ...phoneOptions, storageState: rememberedState });
  page = await context.newPage();
  await page.goto(base);
  await online(page);
  assert.deepEqual(await saved(page), original);
  await page.locator('#saved-entry-button').click();
  const entry = await page.locator('#saved-room-url').inputValue();
  assert.equal(new URL(entry).origin, base);
  assert.ok(!entry.includes(original.token));
  if (process.env.NEARDROP_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.NEARDROP_SCREENSHOT_DIR, 'remembered-entry-mobile.png') });
  await page.locator('#saved-entry-dialog .close-dialog').click();
  console.log('PASS offline phone survived restart and mobile saved-entry guide contains no token.');
  // A single rejected join must preserve the saved record and not silently enroll.
  await page.route('**/api/join', route => route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: '临时拒绝', code: 'UNAUTHORIZED' }) }));
  await page.reload();
  await page.waitForTimeout(700);
  assert.deepEqual(await saved(page), original);
  await page.unroute('**/api/join');
  await page.reload();
  await online(page);
  assert.deepEqual(await saved(page), original);
  console.log('PASS isolated 401 did not erase the remembered identity.');
  // A frozen/late page must never overwrite a newer same-room saved identity.
  const otherTab = await context.newPage();
  await otherTab.goto(base);
  await online(otherTab);
  let releaseJoin;
  let signalJoin;
  const joinSeen = new Promise(resolve => { signalJoin = resolve; });
  const holdJoin = new Promise(resolve => { releaseJoin = resolve; });
  await page.route('**/api/join', async route => {
    const response = await route.fetch();
    signalJoin();
    await holdJoin;
    await route.fulfill({ response });
  });
  await page.reload();
  await Promise.race([joinSeen, new Promise((_, reject) => setTimeout(() => reject(new Error('No delayed join')), 10000))]);
  const newer = { ...original, token: 'B'.repeat(43) };
  await otherTab.evaluate(({ key, session }) => localStorage.setItem(key, JSON.stringify(session)), { key: sessionKey, session: newer });
  releaseJoin();
  await page.waitForTimeout(400);
  assert.deepEqual(await saved(page), newer);
  await otherTab.evaluate(({ key, session }) => localStorage.setItem(key, JSON.stringify(session)), { key: sessionKey, session: original });
  await page.unroute('**/api/join');
  await otherTab.close();
  await page.reload();
  await online(page);
  console.log('PASS stale tab did not overwrite the new saved record.');
  // A new server at the same origin must not receive the old saved token.
  let credentialLeaked = false;
  await page.route('**/api/info', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ service: 'neardrop', serverId: '11111111-2222-4333-8444-555555555555', addresses: [], interfaces: [], localAccess: false, port }) }));
  await page.route('**/api/join', route => { credentialLeaked ||= Boolean(route.request().postDataJSON()?.token); return route.abort(); });
  await page.reload();
  await page.waitForTimeout(800);
  assert.equal(credentialLeaked, false);
  assert.deepEqual(await saved(page), original);
  console.log('PASS different computer did not receive or replace saved credentials.');
  await page.unroute('**/api/info');
  await page.unroute('**/api/join');
  await page.reload();
  await online(page);
  // Forgetting on the computer revokes the old identity without deleting content.
  await desktop.locator('#manage-devices-button').click();
  await desktop.locator('[data-forget-device="' + original.client.id + '"]').click();
  await desktop.locator('#forget-device-confirm').click();
  await desktop.locator('#forget-device-dialog').waitFor({ state: 'hidden' });
  await page.reload();
  await page.waitForTimeout(800);
  assert.deepEqual(await saved(page), original);
  assert.ok(!(await knownDevices()).some(item => item.id === original.client.id));
  assert.equal(await page.locator('#connection.online').count(), 0);
  console.log('PASS explicit forgetting prevents automatic silent re-enrollment.');
  await page.locator('#rejoin-button').click();
  await page.locator('#rejoin-confirm').click();
  await page.waitForTimeout(250);
  const rejoinNotice = await page.locator('#toast-region').innerText();
  if (rejoinNotice) console.log('Rejoin status', rejoinNotice);
  await online(page);
  const replacement = await saved(page);
  assert.notEqual(replacement.client.id, original.client.id);
  assert.notEqual(replacement.token, original.token);
  console.log('PASS explicit rejoin after forgetting creates a new identity without another scan.');
  const restricted = await browser.newContext(phoneOptions);
  await restricted.addInitScript(() => {
    const originalSet = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (this === window.localStorage) throw new DOMException('Disabled for test', 'SecurityError');
      return originalSet.call(this, key, value);
    };
  });
  const restrictedPage = await restricted.newPage();
  await restrictedPage.goto(base);
  await online(restrictedPage);
  assert.equal(await restrictedPage.evaluate(key => localStorage.getItem(key), sessionKey), null);
  assert.match(await restrictedPage.locator('#session-storage-status').innerText(), /临时存储|当前页面/);
  await restricted.close();
  console.log('PASS blocked persistent storage shows an honest temporary-storage warning.');
  await context.close();
  await host.close();
} finally {
  await browser.close();
  await server?.shutdown();
  assert.equal(path.dirname(dataDir), root);
  assert.ok(path.basename(dataDir).startsWith('neardrop-remember-browser-'));
  await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
}
