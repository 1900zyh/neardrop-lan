import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createLanServer } from './server.js';
import { openStore } from './storage.js';

const serverFile = fileURLToPath(new URL('./server.js', import.meta.url));

async function setup(t, overrides = {}) {
  const root = await fs.realpath(os.tmpdir());
  const dataDir = await fs.mkdtemp(path.join(root, 'neardrop-test-'));
  const options = { host: '127.0.0.1', port: 0, retentionHours: 0, ...overrides, dataDir };
  let server;
  let base;
  async function stop() {
    if (!server) return;
    await server.shutdown();
    assert.equal(server.listening, false);
    server = null;
  }
  t.after(async () => {
    try { await stop(); } finally {
      assert.equal(await fs.realpath(dataDir), dataDir);
      assert.equal(path.dirname(dataDir), root);
      await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  async function start() {
    await stop();
    server = await createLanServer(options);
    server.listen(0, options.host);
    await once(server, 'listening');
    base = 'http://127.0.0.1:' + server.address().port;
  }
  await start();

  async function request(method, route, session, data, status = 200, headers = {}) {
    const init = { method, headers, signal: AbortSignal.timeout(10000) };
    if (session) headers.Authorization = 'Bearer ' + session.token;
    if (Buffer.isBuffer(data)) init.body = data;
    else if (data !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(data);
    }
    const response = await fetch(base + route, init);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, status, method + ' ' + route + ' returned ' + response.status);
    if (response.ok && route.startsWith('/api/files/')) return bytes;
    return JSON.parse(bytes.toString());
  }
  function join(name, previous, room = previous?.client.room || 'lobby') {
    return request('POST', '/api/join', null, {
      name, room, fromRoom: previous?.client.room, clientId: previous?.client.id, token: previous?.token,
    });
  }
  return { options, get base() { return base; }, request, join, restart: start, stop };
}

test('same-room identity, text, receipts and request deduplication survive a restart', async (t) => {
  const { request, join, restart } = await setup(t);
  const sender = await join('电脑');
  const receiver = await join('手机');
  const message = { text: '第一行\n文件清单 📁', requestId: 'text-1' };
  const { item } = await request('POST', '/api/messages', sender, message, 201);
  const route = '/api/items/' + item.id + '/receipt';
  const receipt = await request('POST', route, receiver, {});
  assert.equal(receipt.item.receipts.length, 1);
  assert.equal(receipt.item.receipts[0].clientId, receiver.client.id);
  await restart();
  const resumed = await join('电脑', sender);
  const phone = await join('手机', receiver);
  assert.equal(resumed.client.id, sender.client.id);
  assert.equal(resumed.token, sender.token);
  assert.equal(phone.client.id, receiver.client.id);
  assert.equal(phone.token, receiver.token);
  assert.equal(resumed.snapshot.items.length, 1);
  assert.equal(resumed.snapshot.items[0].text, message.text);
  assert.deepEqual(resumed.snapshot.items[0].receipts, receipt.item.receipts);
  const retry = await request('POST', '/api/messages', resumed, message);
  assert.equal(retry.item.id, item.id);
  const repeated = await request('POST', route, phone, {});
  assert.deepEqual(repeated.item.receipts, receipt.item.receipts);
  assert.equal((await request('GET', '/api/snapshot', resumed)).items.length, 1);
});

test('corrupt records are quarantined without blocking healthy history', async (t) => {
  const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'neardrop-corrupt-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await openStore(directory);
  const id = randomUUID();
  await fs.writeFile(path.join(directory, 'records', id + '.json'), '{broken', 'utf8');
  await fs.writeFile(path.join(directory, 'files', id + '.bin'), 'retained payload', 'utf8');
  const reopened = await openStore(directory);
  assert.equal(reopened.saved.length, 0);
  assert.equal(reopened.diagnostics.length, 1);
  assert.match(reopened.diagnostics[0].reason, /无法解析/);
  const corrupt = await fs.readdir(path.join(directory, 'corrupt'));
  const folder = path.join(directory, 'corrupt', corrupt[0]);
  assert.ok(await fs.stat(path.join(folder, 'diagnostic.json')));
  assert.ok((await fs.readdir(folder)).some((name) => name.endsWith('.bin')));
});

test('a ready file with an invalid length is quarantined with its record and payload', async (t) => {
  const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'neardrop-payload-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = await openStore(directory);
  const id = randomUUID();
  const senderId = randomUUID();
  const item = {
    id,
    type: 'file',
    senderId,
    senderName: 'sender',
    name: 'document.bin',
    mime: 'application/octet-stream',
    size: 3,
    offset: 3,
    status: 'ready',
    receipts: [],
    requestKey: senderId + ':file:corrupt',
    createdAt: new Date().toISOString(),
    expiresAt: null,
  };
  await fs.writeFile(store.filePath(id), 'x');
  await store.saveItem('lobby', item);
  const reopened = await openStore(directory);
  assert.equal(reopened.saved.length, 0);
  assert.equal(reopened.diagnostics.length, 1);
  assert.equal(reopened.diagnostics[0].reason, '文件缺失或长度不符');
  const folder = path.join(directory, 'corrupt', (await fs.readdir(path.join(directory, 'corrupt')))[0]);
  const files = await fs.readdir(folder);
  assert.equal(files.length, 3);
  assert.ok(files.some((name) => name.endsWith('.json')));
  assert.ok(files.some((name) => name.endsWith('.bin')));
  assert.ok(files.includes('diagnostic.json'));
});

test('a partial upload resumes at the committed offset and stays downloadable after another restart', async (t) => {
  const bytes = Buffer.from([0, 25, 255, 13, 10, 252, 1]);
  const { join, request, restart } = await setup(t, { maxStorageBytes: bytes.length });
  const sender = await join('上传者');
  const file = { requestId: 'upload', name: '图纸 (1).bin', size: bytes.length };
  const { item } = await request('POST', '/api/transfers', sender, file, 201);
  const route = '/api/transfers/' + item.id;
  const download = '/api/files/' + item.id;
  await request('PUT', route + '?offset=0', sender, bytes.subarray(0, 3));
  await restart();
  const resumed = await join('上传者', sender);
  const retry = await request('POST', '/api/transfers', resumed, file);
  assert.equal(retry.item.id, item.id);
  assert.equal(retry.item.offset, 3);
  const extra = { requestId: 'another', name: '另一个文件', size: 1 };
  await request('POST', '/api/transfers', resumed, extra, 507);
  await request('GET', download, resumed, undefined, 409);
  const stale = await request('PUT', route + '?offset=0', resumed, bytes.subarray(0, 3), 409);
  assert.equal(stale.offset, 3);
  await request('PUT', route + '?offset=3', resumed, bytes.subarray(3));
  await request('POST', route + '/complete', resumed, {});
  await restart();
  const reader = await join('接收端');
  assert.equal(reader.snapshot.items[0].name, file.name);
  assert.equal(reader.snapshot.items[0].status, 'ready');
  assert.deepEqual(await request('GET', download, reader), bytes);
  const part = await request('GET', download, reader, undefined, 206, { Range: 'bytes=2-4' });
  assert.deepEqual(part, bytes.subarray(2, 5));
  await request('POST', '/api/transfers', reader, extra, 507);
});

test('a killed server resumes from the last committed upload offset', async (t) => {
  const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'neardrop-kill-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  let child;
  let base;
  async function startChild() {
    child = fork(serverFile, [], {
      cwd: path.dirname(serverFile),
      env: { ...process.env, DATA_DIR: directory, HOST: '127.0.0.1', PORT: '0' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let output = '';
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('子服务启动超时')), 10000);
      const consume = (chunk) => {
        output += chunk.toString();
        const match = output.match(/本机访问 http:\/\/(?:localhost|127\.0\.0\.1):(\d+)/);
        if (match) { clearTimeout(timer); resolve(Number(match[1])); }
      };
      child.stdout.on('data', consume);
      child.stderr.on('data', consume);
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error('子服务退出 ' + code + ' ' + output)); });
    });
    const port = await ready;
    base = 'http://127.0.0.1:' + port;
    return base;
  }
  async function stopChild(force = false) {
    if (!child) return;
    if (force) child.kill('SIGKILL');
    else child.kill('SIGTERM');
    await once(child, 'exit').catch(() => {});
    child = null;
  }
  t.after(() => stopChild(true));
  await startChild();
  async function request(method, route, session, body, expected = 200, bytes) {
    const headers = session ? { Authorization: 'Bearer ' + session.token } : {};
    if (bytes) headers['Content-Type'] = 'application/octet-stream';
    else if (body !== undefined) { headers['Content-Type'] = 'application/json'; }
    const response = await fetch(base + route, { method, headers, body: bytes || (body === undefined ? undefined : JSON.stringify(body)) });
    assert.equal(response.status, expected);
    if (method === 'GET' && route.startsWith('/api/files/')) return Buffer.from(await response.arrayBuffer());
    return response.json();
  }
  const joined = await request('POST', '/api/join', null, { name: '崩溃测试', room: 'lobby' });
  const payload = Buffer.from('0123456789abcdef');
  const created = await request('POST', '/api/transfers', joined, { requestId: 'kill', name: 'kill.bin', size: payload.length }, 201);
  await request('PUT', '/api/transfers/' + created.item.id + '?offset=0', joined, undefined, 200, payload.subarray(0, 7));
  await fs.appendFile(path.join(directory, 'neardrop-v1', 'files', created.item.id + '.bin'), 'uncommitted tail');
  await stopChild(true);
  await startChild();
  const resumed = await request('POST', '/api/join', null, {
    name: '崩溃测试', room: 'lobby', clientId: joined.client.id, token: joined.token,
  });
  assert.equal(resumed.client.id, joined.client.id);
  assert.equal(resumed.snapshot.items[0].offset, 7);
  const recoveredFile = path.join(directory, 'neardrop-v1', 'files', created.item.id + '.bin');
  assert.equal((await fs.stat(recoveredFile)).size, 7, 'Uncommitted bytes must be truncated after a killed process');
  await request('PUT', '/api/transfers/' + created.item.id + '?offset=7', resumed, undefined, 200, payload.subarray(7));
  await request('POST', '/api/transfers/' + created.item.id + '/complete', resumed, {});
  assert.deepEqual(Buffer.from(await request('GET', '/api/files/' + created.item.id, resumed)), payload);
  await stopChild();
});

test('switching space creates an independent identity and leaves the original space accessible', async (t) => {
  const { request, join, restart } = await setup(t);
  const original = await join('电脑');
  const file = { requestId: 'file', name: '空文件', size: 0 };
  const { item } = await request('POST', '/api/transfers', original, file, 201);
  await request('POST', '/api/transfers/' + item.id + '/complete', original, {});
  const other = await join('电脑', original, 'ABC123');
  assert.notEqual(other.client.id, original.client.id);
  assert.notEqual(other.token, original.token);
  assert.deepEqual(other.snapshot.items, []);
  await request('GET', '/api/files/' + item.id, other, undefined, 404);
  await request('DELETE', '/api/items/' + item.id, other, undefined, 404);
  assert.deepEqual(await request('GET', '/api/files/' + item.id, original), Buffer.alloc(0));
  const [publicMessage] = await Promise.all([
    request('POST', '/api/messages', original, { requestId: 'message', text: '公共空间' }, 201),
    request('POST', '/api/messages', other, { requestId: 'message', text: '第二个空间' }, 201),
  ]);
  await restart();
  const room = await join('电脑', other);
  const lobby = await join('电脑', original);
  assert.equal(room.client.id, other.client.id);
  assert.equal(lobby.client.id, original.client.id);
  assert.deepEqual(room.snapshot.items.map((entry) => entry.text), ['第二个空间']);
  assert.deepEqual(new Set(lobby.snapshot.items.map((entry) => entry.id)), new Set([item.id, publicMessage.item.id]));
});

test('deleting an item frees its storage and does not remove neighboring records', async (t) => {
  const { request, join, restart } = await setup(t, { maxStorageBytes: 3 });
  const sender = await join('电脑');
  const create = (requestId) => request('POST', '/api/messages', sender, { requestId, text: requestId }, 201);
  const retained = await create('keep');
  const deleted = await create('remove');
  const file = { name: 'abc.txt', size: 3, requestId: 'file' };
  const { item } = await request('POST', '/api/transfers', sender, file, 201);
  const route = '/api/transfers/' + item.id;
  await request('PUT', route + '?offset=0', sender, Buffer.from('abc'));
  await request('POST', route + '/complete', sender, {});
  for (const id of [deleted.item.id, item.id]) {
    const result = await request('DELETE', '/api/items/' + id, sender);
    assert.equal(result.ok, true);
  }
  await restart();
  const resumed = await join('电脑', sender);
  assert.deepEqual(resumed.snapshot.items.map((entry) => entry.id), [retained.item.id]);
  await request('GET', '/api/files/' + item.id, resumed, undefined, 404);
  await request('POST', '/api/transfers', resumed, { ...file, requestId: 'replacement' }, 201);
});

test('default history keeps more than 200 records and a large SSE snapshot stays connected', async (t) => {
  const configured = process.env.RETENTION_HOURS;
  delete process.env.RETENTION_HOURS;
  t.after(() => { if (configured !== undefined) process.env.RETENTION_HOURS = configured; });
  const app = await setup(t, { retentionHours: undefined });
  assert.equal((await app.request('GET', '/api/info')).retentionHours, 0);
  const sender = await app.join('电脑');
  const ids = new Set();
  // Put the large records last so even a full-index persistence implementation writes less data.
  const largeText = '文'.repeat(4000);
  for (let i = 0; i < 201; i++) {
    const message = { text: i < 110 ? '记录 ' + i : largeText, requestId: 'history-' + i };
    const { item } = await app.request('POST', '/api/messages', sender, message, 201);
    ids.add(item.id);
  }
  await app.restart();
  const resumed = await app.join('电脑', sender);
  assert.equal(resumed.snapshot.items.length, 201);
  assert.deepEqual(new Set(resumed.snapshot.items.map((item) => item.id)), ids);
  assert.ok(Buffer.byteLength(JSON.stringify(resumed.snapshot)) > 1024 ** 2);

  const response = await fetch(app.base + '/api/events', {
    headers: { Authorization: 'Bearer ' + resumed.token }, signal: AbortSignal.timeout(10000),
  });
  assert.equal(response.status, 200);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let received = '';
  async function readEvent(name) {
    for (;;) {
      const end = received.indexOf('\n\n');
      if (end >= 0) {
        const lines = received.slice(0, end).split('\n');
        received = received.slice(end + 2);
        if (lines.includes('event: ' + name)) return JSON.parse(lines.find((line) => line.startsWith('data: ')).slice(6));
        continue;
      }
      const { value, done } = await reader.read();
      assert.equal(done, false, 'stream ended before ' + name);
      received += value;
    }
  }
  try {
    const snapshot = await readEvent('snapshot');
    assert.equal(snapshot.items.length, 201);
    const next = await app.request('POST', '/api/messages', resumed, { text: '最新消息', requestId: 'next' }, 201);
    assert.equal((await readEvent('item')).item.id, next.item.id);
  } finally { await reader.cancel(); }
});

test('explicit retention expires records while stopped and releases reserved bytes', async (t) => {
  const retentionHours = 0.0003;
  const { join, request, stop, restart } = await setup(t, { retentionHours, maxStorageBytes: 4 });
  assert.equal((await request('GET', '/api/info')).retentionHours, retentionHours);
  const sender = await join('电脑');
  const file = { name: '限时文件', size: 4, requestId: 'temporary' };
  const { item } = await request('POST', '/api/transfers', sender, file, 201);
  const route = '/api/transfers/' + item.id;
  await request('PUT', route + '?offset=0', sender, Buffer.from('abcd'));
  await request('POST', route + '/complete', sender, {});
  await request('POST', '/api/messages', sender, { requestId: 'temporary-text', text: '限时文字' }, 201);
  await restart();
  const beforeExpiry = await join('电脑', sender);
  assert.equal(beforeExpiry.snapshot.items.length, 2);
  await stop();
  await delay(retentionHours * 3_600_000 + 50);
  await restart();
  const fresh = await join('手机');
  assert.deepEqual(fresh.snapshot.items, []);
  await request('POST', '/api/transfers', fresh, { ...file, requestId: 'replacement' }, 201);
});

test('a second instance cannot use the same data directory while in use', async (t) => {
  const { options, request, join, restart } = await setup(t);
  const session = await join('电脑');
  const { item } = await request('POST', '/api/messages', session, { text: '保留', requestId: 'lock' }, 201);
  let duplicate;
  try {
    await assert.rejects(async () => { duplicate = await createLanServer(options); });
  } finally { await duplicate?.shutdown(); }
  await restart();
  const resumed = await join('电脑', session);
  assert.equal(resumed.snapshot.items[0].id, item.id);
});

test('loopback-only service does not advertise a LAN invitation', async (t) => {
  const { request } = await setup(t, {
    networkInterfaces: () => ({ WLAN: [{ family: 'IPv4', address: '192.168.1.23', internal: false }] }),
  });
  const info = await request('GET', '/api/info');
  assert.equal(info.localAccess, true);
  assert.deepEqual(info.addresses, []);
  assert.deepEqual(info.interfaces, []);
});

test('desktop launch status returns the verified service without opening a browser or creating another server', async (t) => {
  const app = await setup(t);
  const env = { ...process.env, DATA_DIR: app.options.dataDir };
  const { stdout } = await promisify(execFile)(process.execPath,
    [serverFile, '--background', '--desktop-status', '--expect-pid=' + process.pid],
    { env, windowsHide: true, timeout: 15000 });
  const [pid, address] = stdout.trim().split(/\r?\n/);
  assert.equal(Number(pid), process.pid);
  const url = new URL(address);
  assert.equal(url.protocol, 'http:');
  assert.equal(url.hostname, 'localhost');
  assert.equal(url.port, new URL(app.base).port);
  const { stdout: regular } = await promisify(execFile)(process.execPath,
    [serverFile, '--background', '--expect-pid=' + process.pid], { env, windowsHide: true, timeout: 15000 });
  assert.match(regular, /邻传已在后台运行 http:\/\/localhost:/);
  assert.equal((await app.request('GET', '/api/info')).port, Number(url.port));
});

// Exercise the read-only check with no node.exe on PATH, just like the portable app.
async function checkWindowsNetwork(dataDir, ...args) {
  const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = fileURLToPath(new URL('./scripts/repair-network.ps1', import.meta.url));
  const env = { ...process.env, DATA_DIR: dataDir, PORT: '' };
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') delete env[key];
  env.PATH = path.join(process.env.SystemRoot, 'System32');
  try {
    const { stdout } = await promisify(execFile)(shell, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-CheckOnly', ...args,
    ], { env, windowsHide: true, timeout: 20000 });
    return { code: 0, ...JSON.parse(stdout) };
  } catch (error) {
    if (!error.stdout) throw error;
    return { code: error.code, ...JSON.parse(error.stdout) };
  }
}

test('Windows network check follows the running service through a dynamic port without PATH', { skip: process.platform !== 'win32' }, async (t) => {
  const app = await setup(t, { host: '0.0.0.0' });
  const { dataDir } = app.options;
  const port = Number(new URL(app.base).port);
  const result = await checkWindowsNetwork(dataDir, '-ExpectedPid', String(process.pid));
  assert.equal(result.error, undefined);
  assert.equal(result.program.toLowerCase(), process.execPath.toLowerCase());
  assert.equal(result.port, port);
  assert.equal(result.ruleName, 'NearDrop-LAN-TCP-' + port);
  assert.equal(result.code, result.configured ? 0 : 2);
  const changed = await checkWindowsNetwork(dataDir, '-ExpectedNode', process.execPath + '.old');
  assert.equal(changed.code, 1);
  assert.equal(changed.configured, false);
  assert.match(changed.error, /进程|路径/);
  const staleTray = await checkWindowsNetwork(dataDir, '-ExpectedPid', String(process.pid + 1));
  assert.equal(staleTray.code, 1);
  assert.match(staleTray.error, /原快船进程/);
  const elevated = await checkWindowsNetwork(path.join(dataDir, 'unused'), '-StoreDirectory',
    path.join(dataDir, 'neardrop-v1'), '-ExpectedPid', String(process.pid), '-ExpectedNode', process.execPath, '-Port', String(port));
  assert.deepEqual(elevated, result);
});

test('Windows network check refuses loopback-only and stopped services', { skip: process.platform !== 'win32' }, async (t) => {
  const app = await setup(t);
  const local = await checkWindowsNetwork(app.options.dataDir);
  assert.equal(local.code, 1);
  assert.equal(local.configured, false);
  assert.match(local.error, /仅本机/);
  await app.stop();
  const stopped = await checkWindowsNetwork(app.options.dataDir);
  assert.equal(stopped.code, 1);
  assert.equal(stopped.configured, false);
  assert.match(stopped.error, /启动/);
});

test('invitation addresses and adapter types update together as the host changes networks', async (t) => {
  const address = (ip) => ({ family: 'IPv4', address: ip, internal: false });
  let interfaces = {
    'VMware Network Adapter VMnet8': [address('192.168.88.1')],
    WLAN: [address('192.168.1.14')],
    Ethernet: [address('10.0.0.5')],
  };
  const { request } = await setup(t, { host: '0.0.0.0', networkInterfaces: () => interfaces });
  const info = await request('GET', '/api/info');
  const url = (ip) => 'http://' + ip + ':' + info.port;
  assert.deepEqual(info.addresses, [url('192.168.1.14'), url('10.0.0.5'), url('192.168.88.1')]);
  assert.deepEqual(info.interfaces.map((entry) => entry.url), info.addresses);
  assert.deepEqual(info.interfaces.map((entry) => entry.kind), ['wifi', 'ethernet', 'virtual']);
  assert.deepEqual(info.interfaces.map((entry) => entry.name), ['WLAN', 'Ethernet', 'VMware Network Adapter VMnet8']);
  interfaces = { WLAN: [address('192.168.5.16')] };
  const changed = await request('GET', '/api/info');
  assert.deepEqual(changed.addresses, [url('192.168.5.16')]);
  assert.deepEqual(changed.interfaces.map((entry) => entry.url), changed.addresses);
  interfaces = {};
  assert.deepEqual((await request('GET', '/api/info')).addresses, []);
});
