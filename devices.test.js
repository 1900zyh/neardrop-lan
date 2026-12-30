import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createLanServer } from './server.js';
import { openStore } from './storage.js';

const hash = (token) => createHash('sha256').update(token).digest('hex');
const token = () => randomBytes(32).toString('base64url');

function responseBody(response) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    response.on('data', (chunk) => chunks.push(chunk));
    response.on('error', reject);
    response.on('end', () => resolve({ status: response.statusCode, bytes: Buffer.concat(chunks) }));
  });
}

async function setup(t, overrides = {}, prepare) {
  const temporary = await fs.realpath(os.tmpdir());
  const dataDir = await fs.mkdtemp(path.join(temporary, 'neardrop-devices-'));
  const root = path.join(dataDir, 'neardrop-v1');
  const options = { host: '127.0.0.1', port: 0, retentionHours: 0, ...overrides, dataDir };
  let server;
  let base;
  async function stop() {
    if (server) { await server.shutdown(); server = null; }
  }
  t.after(async () => {
    try { await stop(); } finally {
      assert.equal(await fs.realpath(dataDir), dataDir);
      assert.equal(path.dirname(dataDir), temporary);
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
  if (prepare) await prepare(root);
  await start();
  async function request(method, route, session, data, expected = 200, extra = {}) {
    const headers = { ...extra.headers };
    if (session) headers.Authorization = 'Bearer ' + session.token;
    let body;
    if (Buffer.isBuffer(data)) body = data;
    else if (data !== undefined) { headers['Content-Type'] = 'application/json'; body = Buffer.from(JSON.stringify(data)); }
    if (body) headers['Content-Length'] = body.length;
    const result = await new Promise((resolve, reject) => {
      const req = http.request((extra.base || base) + route, { method, headers, agent: false }, (res) => responseBody(res).then(resolve, reject));
      req.on('error', reject);
      req.setTimeout(5000, () => req.destroy(new Error('Request timed out')));
      req.end(body);
    });
    assert.equal(result.status, expected, method + ' ' + route + ' returned ' + result.status + ' ' + result.bytes);
    return route.startsWith('/api/files/') && expected < 300 ? result.bytes : JSON.parse(result.bytes.toString());
  }
  function join(name, previous, extra = {}, expected = 200) {
    return request('POST', '/api/join', null, {
      name, room: previous?.client.room || 'lobby', token: previous?.token, clientId: previous?.client.id,
      serverId: previous?.serverId, ...extra,
    }, expected);
  }
  return { options, root, get base() { return base; }, request, join, stop, restart: start };
}

async function events(t, app, session) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  timer.unref();
  const response = await fetch(app.base + '/api/events', { headers: { Authorization: 'Bearer ' + session.token }, signal: controller.signal });
  assert.equal(response.status, 200);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  t.after(async () => { clearTimeout(timer); await reader.cancel().catch(() => {}); controller.abort(); });
  let buffer = '';
  const seen = [];
  async function next(event) {
    for (;;) {
      const end = buffer.indexOf('\n\n');
      if (end >= 0) {
        const lines = buffer.slice(0, end).split('\n');
        buffer = buffer.slice(end + 2);
        const name = lines.find((line) => line.startsWith('event: '))?.slice(7);
        if (name) seen.push(name);
        if (name === event) return JSON.parse(lines.find((line) => line.startsWith('data: ')).slice(6));
        continue;
      }
      const { value, done } = await reader.read();
      assert.equal(done, false, 'Stream closed before ' + event);
      buffer += value;
    }
  }
  async function closed() { while (!(await reader.read()).done) { /* Drain events queued before revocation. */ } }
  await next('snapshot');
  return { next, closed, seen };
}

function incompleteJson(t, app, route, session, body) {
  const bytes = Buffer.from(JSON.stringify(body));
  const headers = { 'Content-Type': 'application/json', 'Content-Length': bytes.length };
  if (session) headers.Authorization = 'Bearer ' + session.token;
  let req;
  const result = new Promise((resolve, reject) => {
    req = http.request(app.base + route, { method: route === '/api/profile' ? 'PATCH' : 'POST', headers, agent: false },
      (res) => responseBody(res).then(resolve, reject));
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('Incomplete request timed out')));
    req.write(bytes.subarray(0, 1));
  });
  result.catch(() => {});
  t.after(() => req.destroy());
  return async () => { req.end(bytes.subarray(1)); return result; };
}

test('server identity is stable per data directory and join enforces binding without silently minting', async (t) => {
  const app = await setup(t);
  const info = await app.request('GET', '/api/info');
  assert.equal(info.service, 'neardrop');
  assert.match(info.serverId, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  const host = await app.join('Desktop', null, { serverId: info.serverId });
  assert.equal(host.service, info.service);
  assert.equal(host.serverId, info.serverId);
  const identityFile = path.join(app.root, 'server-id.json');
  assert.deepEqual(JSON.parse(await fs.readFile(identityFile, 'utf8')), { version: 1, id: info.serverId });
  const changed = await app.join('Desktop', host, { serverId: randomUUID() }, 409);
  assert.equal(changed.code, 'SERVER_CHANGED');
  assert.equal(changed.service, 'neardrop');
  assert.equal(changed.serverId, info.serverId);
  for (const invalid of [token(), 'malformed', ' ', 123]) {
    const forgotten = await app.join('Unknown', null, { token: invalid }, 401);
    assert.equal(forgotten.code, 'DEVICE_FORGOTTEN');
    assert.equal(forgotten.service, 'neardrop');
    assert.equal(forgotten.serverId, info.serverId);
    assert.equal(forgotten.remembered, false);
  }
  assert.equal((await app.request('POST', '/api/join', null, { token: token() }, 401)).code, 'DEVICE_FORGOTTEN');
  assert.equal((await fs.readdir(path.join(app.root, 'devices'))).length, 1);
  await app.restart();
  assert.equal((await app.request('GET', '/api/info')).serverId, info.serverId);
  const resumed = await app.request('POST', '/api/join', null, { name: 'Desktop', token: host.token, serverId: info.serverId });
  assert.equal(resumed.client.id, host.client.id);
  assert.equal(resumed.token, host.token);
  assert.equal(resumed.serverId, info.serverId);
  const other = await setup(t);
  assert.notEqual((await other.request('GET', '/api/info')).serverId, info.serverId);
});

test('offline profiles, mobile, names and ISO join times persist without poll or chunk rewrites', async (t) => {
  const app = await setup(t, { sweepIntervalMs: 10 });
  const host = await app.join('Desktop');
  const phone = await app.join('Phone', null, { mobile: true });
  await app.request('PATCH', '/api/profile', phone, { name: 'Renamed phone' });
  const filename = path.join(app.root, 'devices', hash(phone.token) + '.json');
  const original = await fs.readFile(filename, 'utf8');
  const originalStat = await fs.stat(filename, { bigint: true });
  const saved = JSON.parse(original);
  assert.equal(saved.mobile, true);
  assert.equal(saved.name, 'Renamed phone');
  assert.equal(saved.lastSeen, new Date(saved.lastSeen).toISOString());
  assert.equal(saved.service, 'neardrop');
  assert.equal(saved.serverId, phone.serverId);
  await app.request('GET', '/api/snapshot', phone);
  await app.request('GET', '/api/devices', host);
  const { item } = await app.request('POST', '/api/transfers', phone, { requestId: 'no-device-rewrite', name: 'one.bin', size: 1 }, 201);
  await app.request('PUT', '/api/transfers/' + item.id + '?offset=0', phone, Buffer.from('x'));
  assert.equal(await fs.readFile(filename, 'utf8'), original);
  const unchanged = await fs.stat(filename, { bigint: true });
  assert.deepEqual([unchanged.ino, unchanged.mtimeNs], [originalStat.ino, originalStat.mtimeNs]);
  await app.restart();
  const { devices } = await app.request('GET', '/api/devices', host);
  assert.equal(devices.length, 2);
  assert.ok(devices.every((entry) => entry.online === false));
  const offline = devices.find((entry) => entry.id === phone.client.id);
  assert.deepEqual(offline, { id: phone.client.id, name: 'Renamed phone', room: 'lobby', mobile: true, online: false, lastSeen: saved.lastSeen });
  for (const entry of devices) assert.deepEqual(Object.keys(entry).sort(), ['id', 'lastSeen', 'mobile', 'name', 'online', 'room']);
  const serialized = JSON.stringify(devices);
  for (const secret of [host.token, phone.token, hash(host.token), hash(phone.token), 'tokenHash', 'token']) assert.ok(!serialized.includes(secret));
  // Register an offline client, then let the real sweep evict its in-memory entry.
  await app.request('GET', '/api/unknown', phone, undefined, 404);
  let now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now);
  now += 3_600_001;
  await delay(50);
  assert.deepEqual((await app.request('GET', '/api/devices', host)).devices.find((entry) => entry.id === phone.client.id), offline);
  clock.mock.restore();
  const resumed = await app.join('Renamed phone', phone);
  assert.equal(resumed.client.id, phone.client.id);
  assert.ok(Date.parse(JSON.parse(await fs.readFile(filename, 'utf8')).lastSeen) > Date.parse(saved.lastSeen));
  assert.equal((await app.request('GET', '/api/devices', host)).devices.find((entry) => entry.id === phone.client.id).mobile, true);
});

test('different-room tokens create independent identities and management stays within the authenticated room', async (t) => {
  const app = await setup(t);
  const lobby = await app.join('Desktop');
  const phone = await app.join('Phone');
  const other = await app.join('Desktop', lobby, { room: 'ABC123' });
  assert.notEqual(other.client.id, lobby.client.id);
  assert.notEqual(other.token, lobby.token);
  assert.deepEqual(new Set((await app.request('GET', '/api/devices', lobby)).devices.map((entry) => entry.id)), new Set([lobby.client.id, phone.client.id]));
  assert.deepEqual((await app.request('GET', '/api/devices', other)).devices.map((entry) => entry.id), [other.client.id]);
  await app.request('DELETE', '/api/devices/' + phone.client.id, other, undefined, 404);
  await app.request('DELETE', '/api/devices/' + other.client.id, lobby, undefined, 404);
  await app.request('DELETE', '/api/devices/' + lobby.client.id, lobby, undefined, 400);
  await app.restart();
  assert.equal((await app.join('Desktop', lobby)).client.id, lobby.client.id);
  assert.equal((await app.join('Desktop', other)).client.id, other.client.id);
});

test('device list and deletion require authentication and localhost management access', async (t) => {
  const app = await setup(t, { host: '0.0.0.0' });
  const host = await app.join('Desktop');
  const phone = await app.join('Phone');
  const route = '/api/devices/' + phone.client.id;
  await app.request('GET', '/api/devices', null, undefined, 401);
  await app.request('DELETE', route, null, undefined, 401);
  await app.request('GET', '/api/devices?token=' + host.token, null, undefined, 401);
  const port = new URL(app.base).port;
  let remote;
  const candidates = [...new Set(Object.values(os.networkInterfaces()).flat().filter((entry) => !entry.internal && ['IPv4', 4].includes(entry.family)).map((entry) => entry.address))];
  for (const address of candidates) {
    const candidate = { base: 'http://' + address + ':' + port };
    try {
      const info = await app.request('GET', '/api/info', null, undefined, 200, candidate);
      if (!info.localAccess) { remote = candidate; t.diagnostic('Verified access through nonloopback IPv4 ' + address); break; }
    } catch { /* A disconnected interface may still be listed by the operating system. */ }
  }
  if (!remote) {
    remote = { headers: { Host: os.hostname().toLowerCase() + ':' + port } };
    t.diagnostic('No reachable nonloopback IPv4, using a recognized nonlocalhost Host header');
  }
  assert.equal((await app.request('GET', '/api/info', null, undefined, 200, remote)).localAccess, false);
  await app.request('GET', '/api/devices', host, undefined, 403, remote);
  await app.request('DELETE', route, host, undefined, 403, remote);
  const spoofed = { ...remote, headers: { ...remote.headers, 'X-Forwarded-For': '127.0.0.1', 'X-Forwarded-Host': 'localhost' } };
  await app.request('DELETE', route, host, undefined, 403, spoofed);
  // Also exercise the hostname half of localAccess on a real loopback connection.
  const hostnameOnly = { headers: { Host: os.hostname().toLowerCase() + ':' + port } };
  await app.request('GET', '/api/devices', host, undefined, 403, hostnameOnly);
  await app.request('DELETE', route, host, undefined, 403, hostnameOnly);
  assert.equal((await app.request('GET', '/api/devices', host)).devices.length, 2);
  await app.request('DELETE', route, host);
});

test('forget revokes streams and stale requests, survives restart and preserves messages, files and receipts', async (t) => {
  const app = await setup(t);
  const host = await app.join('Desktop');
  const hostEvents = await events(t, app, host);
  const other = await app.join('Other room', null, { room: 'ABC123' });
  const otherEvents = await events(t, app, other);
  const phone = await app.join('Phone', null, { mobile: true });
  assert.deepEqual(await hostEvents.next('devices-changed'), {});
  const phoneEvents = await events(t, app, phone);
  const secondPhoneEvents = await events(t, app, phone);
  const { item: message } = await app.request('POST', '/api/messages', host, { requestId: 'host-text', text: 'Keep receipt' }, 201);
  await app.request('POST', '/api/items/' + message.id + '/receipt', phone, {});
  await app.request('POST', '/api/messages', phone, { requestId: 'phone-text', text: 'Keep forgotten sender' }, 201);
  const bytes = Buffer.from('remember this file');
  const { item: file } = await app.request('POST', '/api/transfers', phone, { requestId: 'phone-file', name: 'retained.bin', size: bytes.length }, 201);
  await app.request('PUT', '/api/transfers/' + file.id + '?offset=0', phone, bytes);
  await app.request('POST', '/api/transfers/' + file.id + '/complete', phone, {});
  await app.request('POST', '/api/items/' + file.id + '/receipt', host, {});
  const history = (await app.request('GET', '/api/snapshot', host)).items;
  const records = await fs.readdir(path.join(app.root, 'records'));
  const metadata = await Promise.all(records.map((name) => fs.readFile(path.join(app.root, 'records', name), 'utf8')));
  const finishJoin = incompleteJson(t, app, '/api/join', null, { name: 'Stale phone', room: 'lobby', token: phone.token, clientId: phone.client.id, serverId: phone.serverId });
  const finishRename = incompleteJson(t, app, '/api/profile', phone, { name: 'Stale rename' });
  await delay(20);
  assert.deepEqual(await app.request('DELETE', '/api/devices/' + phone.client.id, host), { ok: true });
  assert.deepEqual(await hostEvents.next('devices-changed'), {});
  await Promise.all([phoneEvents.closed(), secondPhoneEvents.closed()]);
  const staleJoin = await finishJoin();
  assert.equal(staleJoin.status, 401);
  assert.equal(JSON.parse(staleJoin.bytes).code, 'DEVICE_FORGOTTEN');
  assert.equal((await finishRename()).status, 401);
  await app.request('DELETE', '/api/devices/' + phone.client.id, host, undefined, 404);
  await app.request('GET', '/api/snapshot', phone, undefined, 401);
  await app.request('GET', '/api/events?token=' + phone.token, null, undefined, 401);
  await app.join('Phone', phone, {}, 401);
  await app.join('Phone', phone, { room: 'XYZ789' }, 401);
  await assert.rejects(fs.access(path.join(app.root, 'devices', hash(phone.token) + '.json')), { code: 'ENOENT' });
  assert.deepEqual((await app.request('GET', '/api/snapshot', host)).items, history);
  assert.deepEqual(await Promise.all(records.map((name) => fs.readFile(path.join(app.root, 'records', name), 'utf8'))), metadata);
  const marker = await app.request('POST', '/api/messages', other, { requestId: 'room-marker', text: 'Other room still works' }, 201);
  assert.equal((await otherEvents.next('item')).item.id, marker.item.id);
  assert.ok(!otherEvents.seen.includes('devices-changed'));
  await app.restart();
  const forgotten = await app.join('Phone', phone, {}, 401);
  assert.equal(forgotten.code, 'DEVICE_FORGOTTEN');
  assert.equal(forgotten.remembered, false);
  assert.equal(forgotten.service, 'neardrop');
  assert.equal(forgotten.serverId, host.serverId);
  const { devices } = await app.request('GET', '/api/devices', host);
  assert.deepEqual(devices.map((entry) => entry.id), [host.client.id]);
  assert.deepEqual((await app.request('GET', '/api/snapshot', host)).items, history);
  assert.deepEqual(await app.request('GET', '/api/files/' + file.id, host), bytes);
  const fresh = await app.join('Phone again', null, { clientId: phone.client.id, serverId: phone.serverId });
  assert.notEqual(fresh.client.id, phone.client.id);
  assert.notEqual(fresh.token, phone.token);
});

test('forget rejects already authenticated message and transfer bodies submitted later', async (t) => {
  const app = await setup(t);
  const host = await app.join('Desktop');
  const phone = await app.join('Phone');
  const finishMessage = incompleteJson(t, app, '/api/messages', phone, { requestId: 'late-message', text: 'Must not appear' });
  const finishTransfer = incompleteJson(t, app, '/api/transfers', phone, { requestId: 'late-file', name: 'late.txt', size: 4 });
  await new Promise(resolve => setTimeout(resolve, 50));
  await app.request('DELETE', '/api/devices/' + phone.client.id, host);
  assert.equal((await finishMessage()).status, 401);
  assert.equal((await finishTransfer()).status, 401);
  assert.deepEqual((await app.request('GET', '/api/snapshot', host)).items, []);
});

test('legacy profiles allow missing lastSeen and migrate in place on successful joins', async (t) => {
  const legacyToken = token();
  const id = randomUUID();
  const app = await setup(t, {}, async (root) => {
    await fs.mkdir(path.join(root, 'devices'), { recursive: true });
    await fs.writeFile(path.join(root, 'devices', hash(legacyToken) + '.json'), JSON.stringify({ version: 1, id, name: 'Legacy phone', room: 'lobby', mobile: true }));
  });
  const host = await app.join('Desktop');
  const legacy = (await app.request('GET', '/api/devices', host)).devices.find((entry) => entry.id === id);
  assert.equal(legacy.lastSeen, null);
  assert.equal(legacy.online, false);
  const session = await app.request('POST', '/api/join', null, { name: 'Migrated phone', room: 'lobby', clientId: id, token: legacyToken });
  assert.equal(session.client.id, id);
  assert.equal(session.token, legacyToken);
  const stored = JSON.parse(await fs.readFile(path.join(app.root, 'devices', hash(legacyToken) + '.json'), 'utf8'));
  assert.equal(stored.service, 'neardrop');
  assert.equal(stored.serverId, host.serverId);
  assert.equal(stored.mobile, true);
  assert.equal(stored.name, 'Migrated phone');
  assert.equal(stored.lastSeen, new Date(stored.lastSeen).toISOString());
  await app.restart();
  assert.equal((await app.join('Migrated phone', session)).client.id, id);
});

test('persistent device limit counts offline records across rooms with no expiry and frees a slot on forget', async (t) => {
  const hostToken = token();
  const hostId = randomUUID();
  let first;
  const app = await setup(t, { retentionHours: 0.000001 }, async (root) => {
    const store = await openStore(root);
    await store.saveDevice({ id: hostId, name: 'Host', room: 'lobby', mobile: false, tokenHash: hash(hostToken) });
    for (let start = 0; start < 1999; start += 64) {
      await Promise.all(Array.from({ length: Math.min(64, 1999 - start) }, async (_, offset) => {
        const index = start + offset;
        const profile = { version: 1, id: randomUUID(), name: 'Offline ' + index, room: index % 2 ? 'ABC123' : 'lobby', mobile: true, lastSeen: '2000-01-01T00:00:00.000Z', service: 'neardrop', serverId: store.serverId };
        if (index === 0) first = profile.id;
        await fs.writeFile(path.join(root, 'devices', hash('seed-' + index) + '.json'), JSON.stringify(profile));
      }));
    }
  });
  const host = await app.request('POST', '/api/join', null, { name: 'Host', room: 'lobby', clientId: hostId, token: hostToken });
  assert.equal((await app.request('GET', '/api/devices', host)).devices.length, 1001);
  assert.equal((await app.join('Overflow', null, {}, 503)).code, 'CLIENT_LIMIT');
  await app.join('Other room overflow', host, { room: 'XYZ789' }, 503);
  await app.request('DELETE', '/api/devices/' + first, host);
  const fresh = await app.join('New phone');
  assert.notEqual(fresh.client.id, first);
  assert.equal((await fs.readdir(path.join(app.root, 'devices'))).length, 2000);
  await app.restart();
  assert.equal((await app.join('Still full', null, {}, 503)).code, 'CLIENT_LIMIT');
  assert.equal((await app.join('Host', host)).client.id, hostId);
});

test('store excludes malformed filenames and profiles with useful diagnostics and validates path arguments', async (t) => {
  const app = await setup(t);
  const host = await app.join('Host');
  await app.stop();
  const valid = { version: 1, id: randomUUID(), name: 'Valid legacy', room: 'lobby' };
  const samples = [
    ['invalid-name.json', JSON.stringify(valid)],
    [hash('bad-json') + '.json', '{broken'],
    [hash('bad-null') + '.json', 'null'],
    [hash('bad-room') + '.json', JSON.stringify({ ...valid, room: '../escape' })],
    [hash('bad-mobile') + '.json', JSON.stringify({ ...valid, mobile: 'true' })],
    [hash('bad-time') + '.json', JSON.stringify({ ...valid, lastSeen: 'yesterday' })],
    [hash('foreign-server') + '.json', JSON.stringify({ ...valid, service: 'neardrop', serverId: randomUUID() })],
    [hash('foreign-service') + '.json', JSON.stringify({ ...valid, service: 'nearremote', serverId: host.serverId })],
  ];
  for (const [name, contents] of samples) await fs.writeFile(path.join(app.root, 'devices', name), contents);
  const store = await openStore(app.root);
  assert.equal(store.deviceCount, 1);
  assert.equal(store.diagnostics.length, samples.length);
  for (const [name, contents] of samples) {
    const diagnostic = store.diagnostics.find((entry) => entry.path === path.join(app.root, 'devices', name));
    assert.ok(diagnostic?.reason);
    assert.ok(diagnostic.message.includes(name));
    assert.equal(await fs.readFile(diagnostic.path, 'utf8'), contents);
  }
  assert.equal(store.findDevice('../server-id'), null);
  await assert.rejects(store.saveDevice({ ...valid, tokenHash: '../escape' }), /文件名/);
  assert.equal(await store.removeDevice('../escape', 'lobby'), null);
  assert.equal(store.findDevice(hash(host.token)).id, host.client.id);
});

test('invalid persisted server identity aborts startup and preserves the corrupt file', async (t) => {
  const app = await setup(t);
  const original = await app.request('GET', '/api/info');
  await app.stop();
  const filename = path.join(app.root, 'server-id.json');
  const saved = await fs.readFile(filename, 'utf8');
  for (const corrupt of ['{broken', JSON.stringify({ version: 1, id: 'not-a-uuid' }), JSON.stringify({ version: 99, id: randomUUID() })]) {
    await fs.writeFile(filename, corrupt);
    await assert.rejects(createLanServer(app.options), /电脑标识.*保留原文件/);
    assert.equal(await fs.readFile(filename, 'utf8'), corrupt);
  }
  await fs.writeFile(filename, saved);
  await app.restart();
  assert.equal((await app.request('GET', '/api/info')).serverId, original.serverId);
});
