import http from 'node:http';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { fileURLToPath } from 'node:url';
import { claimDirectory, dataDirectory, openBrowser, runLauncher } from './launcher.js';
import { expired, openStore } from './storage.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const VERSION = '1.3.0';
const SAFE_IMAGES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);
const PUBLIC_FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/qr.js', ['qr.js', 'text/javascript; charset=utf-8']],
  ['/theme.js', ['theme.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/icons.svg', ['icons.svg', 'image/svg+xml']],
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
]);

class HttpError extends Error {
  constructor(status, message, code, details = {}) {
    super(message);
    Object.assign(this, { status, code, details });
  }
}

function positiveNumber(value, fallback, name, integer = true) {
  if (value === undefined || value === '') return fallback;
  const result = Number(value);
  if (!Number.isFinite(result) || result <= 0 || (integer && !Number.isSafeInteger(result))) {
    throw new Error(`${name} 必须是大于 0 的${integer ? '整数' : '数字'}`);
  }
  return result;
}

function interfaceKind(name) {
  if (/vmware|vmnet|virtual|vethernet|wsl|docker|tun(?:nel)?|tap|clash|mihomo|vpn|hyper-v|tailscale|zerotier|wireguard|loopback|bluetooth|wi[- ]?fi direct|蓝牙|虚拟/i.test(name)) return 'virtual';
  if (/wi[- ]?fi|wlan|wireless|无线/i.test(name)) return 'wifi';
  if (/ethernet|以太网|本地连接|^eth[0-9]/i.test(name)) return 'ethernet';
  return 'other';
}

function lanInterfaces(port, interfaces) {
  const priority = { wifi: 0, ethernet: 1, other: 2, virtual: 3 };
  const addresses = new Map();
  for (const [name, list] of Object.entries(interfaces || {})) {
    const kind = interfaceKind(name);
    for (const item of list || []) {
      if (item?.internal || !isIPv4(item?.address) || !['IPv4', 4].includes(item.family)) continue;
      const [first, second] = item.address.split('.').map(Number);
      if (first === 0 || first === 127 || first >= 224 || (first === 169 && second === 254)) continue;
      // Discard benchmark/TUN addresses commonly assigned by proxy software.
      if (first === 198 && [18, 19].includes(second)) continue;
      const local = first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
      const rank = priority[kind] + (local ? 0 : 4);
      const url = 'http://' + item.address + ':' + port;
      if (!addresses.has(url) || addresses.get(url).rank > rank) addresses.set(url, { rank, name, kind, url });
    }
  }
  return [...addresses.values()].sort((a, b) => a.rank - b.rank).map(({ name, kind, url }) => ({ name, kind, url }));
}

export function localAddresses(port, interfaces = os.networkInterfaces()) {
  return lanInterfaces(port, interfaces).map((item) => item.url);
}

function isLoopback(address) {
  return address === '::1' || address?.replace(/^::ffff:/, '').startsWith('127.');
}

function serviceAddresses(server, getInterfaces = os.networkInterfaces) {
  const { address, port } = server.address();
  const wildcard = address === '0.0.0.0' || address === '::';
  const host = wildcard || address === '127.0.0.1' ? 'localhost' : address.includes(':') ? '[' + address + ']' : address;
  const local = 'http://' + host + ':' + port;
  let interfaces = [];
  if (!isLoopback(address)) {
    try { interfaces = lanInterfaces(port, getInterfaces()); } catch { /* Retry on the next info request. */ }
    if (!wildcard) interfaces = [interfaces.find((item) => item.url === local) || { url: local, name: address, kind: 'other' }];
  }
  return { local, interfaces, addresses: interfaces.map((item) => item.url), port };
}

function textValue(value, max, label) {
  if (typeof value !== 'string') throw new HttpError(400, `请提供${label}`, 'INVALID_INPUT');
  const result = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
  if (!result || result.length > max) throw new HttpError(400, `${label}长度应为 1–${max} 个字符`, 'INVALID_INPUT');
  return result;
}

function requestKey(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_.:-]{1,100}$/.test(value)) {
    throw new HttpError(400, '请求标识无效，请刷新后重试', 'INVALID_REQUEST_ID');
  }
  return value;
}

async function readJson(req, limit = 64 * 1024) {
  if (!(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
    throw new HttpError(415, '请使用 JSON 格式发送请求', 'INVALID_CONTENT_TYPE');
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > limit) throw new HttpError(413, '请求内容过长', 'PAYLOAD_TOO_LARGE');
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
    return data;
  } catch {
    throw new HttpError(400, '请求格式无效', 'INVALID_JSON');
  }
}

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

function publicItem(item) {
  const result = {
    id: item.id, type: item.type, senderId: item.senderId, senderName: item.senderName,
    createdAt: item.createdAt, status: item.status, receipts: item.receipts,
    expiresAt: item.expiresAt,
  };
  if (item.type === 'text') result.text = item.text;
  else Object.assign(result, { name: item.name, size: item.size, mime: item.mime, offset: item.offset });
  return result;
}

/** Create a LAN relay. Call shutdown() to finish ongoing writes and release the data directory. */
export async function createLanServer(options = {}) {
  const config = {
    port: Number(options.port ?? process.env.PORT ?? 3210),
    host: options.host ?? process.env.HOST ?? '0.0.0.0',
    maxFileSize: positiveNumber(options.maxFileSize ?? process.env.MAX_FILE_SIZE, 2 * 1024 ** 3, 'MAX_FILE_SIZE'),
    chunkSize: positiveNumber(options.chunkSize, 1024 ** 2, 'chunkSize'),
    retentionHours: Number(options.retentionHours ?? process.env.RETENTION_HOURS ?? 0),
    maxStorageBytes: positiveNumber(options.maxStorageBytes ?? process.env.MAX_STORAGE_BYTES, 10 * 1024 ** 3, 'MAX_STORAGE_BYTES'),
    maxItems: positiveNumber(options.maxItems ?? process.env.MAX_ITEMS, 2000, 'MAX_ITEMS'),
    sweepIntervalMs: positiveNumber(options.sweepIntervalMs, 60_000, 'sweepIntervalMs'),
    shutdownGraceMs: positiveNumber(options.shutdownGraceMs, 1000, 'shutdownGraceMs'),
  };
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) throw new Error('PORT 必须是 0–65535 的整数');
  const retentionMs = config.retentionHours * 3_600_000;
  if (!(retentionMs >= 0) || !Number.isFinite(new Date(Date.now() + retentionMs).getTime())) {
    throw new Error('RETENTION_HOURS 必须是非负的有效小时数，0 表示长期保存。');
  }
  const partialMs = Math.min(retentionMs || Infinity, 7 * 86_400_000);
  const expiry = (partial = false) => {
    const lifetime = partial ? partialMs : retentionMs;
    return lifetime ? new Date(Date.now() + lifetime).toISOString() : null;
  };
  const root = path.join(dataDirectory(options.dataDir), 'neardrop-v1');
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const dataDir = await fs.realpath(root);
  let server;
  const releaseDirectory = await claimDirectory(dataDir,
    () => server?.listening ? serviceAddresses(server).local : null,
    () => server.shutdown());
  let store;
  try { store = await openStore(dataDir); }
  catch (error) { await releaseDirectory(); throw error; }
  for (const diagnostic of store.diagnostics || []) console.error('[数据恢复] ' + diagnostic.message);
  const identity = { service: 'neardrop', serverId: store.serverId };
  const clients = new Map();
  const tokens = new Map();
  const rooms = new Map();
  const rates = new Map();
  let reservedBytes = 0;
  let closing = false;

  const roomFor = (name) => {
    if (!rooms.has(name)) rooms.set(name, { items: new Map(), requests: new Map() });
    return rooms.get(name);
  };
  for (const { room, item } of store.saved) {
    const state = roomFor(room);
    state.items.set(item.id, item);
    state.requests.set(item.requestKey, item.id);
    if (item.reserved) reservedBytes += item.size;
  }
  store.saved.length = 0;
  // Serialize metadata commits. Upload data streams and downloads remain independent.
  let pending = Promise.resolve();
  function commit(action) {
    const operation = pending.then(action);
    pending = operation.catch(() => {});
    return operation;
  }
  const clientView = (client) => ({ id: client.id, name: client.name, room: client.room });
  const onlineClients = (room) => [...clients.values()]
    .filter((client) => client.room === room && client.online)
    .map((client) => ({ id: client.id, name: client.name, online: true, mobile: client.mobile }));
  const snapshot = (room) => ({
    clients: onlineClients(room),
    items: [...roomFor(room).items.values()].filter((item) => !expired(item)).map(publicItem),
  });
  const send = (stream, event, data) => {
    if (stream.destroyed || stream.writableEnded) return;
    // A single large history is allowed. Bound extra bytes queued behind a stalled write.
    if (stream.writableLength > (stream.initialBuffer || 0) + 1024 ** 2) { stream.destroy(); return; }
    const ready = stream.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
    if (!ready && !stream.initialBuffer) {
      stream.initialBuffer = stream.writableLength;
      stream.once('drain', () => { stream.initialBuffer = 0; });
    }
  };
  const broadcast = (room, event, data) => {
    for (const client of clients.values()) {
      if (client.room === room) for (const stream of client.streams) send(stream, event, data);
    }
  };
  const presence = (room) => broadcast(room, 'presence', { clients: onlineClients(room) });
  const itemEvent = (room, item) => broadcast(room, 'item', { item: publicItem(item) });
  const markOnline = (client) => {
    clearTimeout(client.offlineTimer);
    client.lastActive = Date.now();
    const changed = !client.online;
    client.online = true;
    if (changed) presence(client.room);
  };
  const markOfflineLater = (client) => {
    if (clients.get(client.id) !== client) return;
    clearTimeout(client.offlineTimer);
    client.offlineTimer = setTimeout(() => {
      if (client.streams.size) return;
      client.online = false;
      client.lastActive = Date.now();
      presence(client.room);
    }, 15_000);
    client.offlineTimer.unref();
  };
  const removeItem = async (room, item) => {
    const state = roomFor(room);
    item.locked = true;
    try {
      await store.removeItem(item);
      state.items.delete(item.id);
      state.requests.delete(item.requestKey);
      if (item.reserved) reservedBytes -= item.size;
    } finally { item.locked = false; }
  };
  const removeExpiredItems = async (room, state, now = Date.now()) => {
    let removed = false;
    for (const item of state.items.values()) {
      if (item.locked || !expired(item, now)) continue;
      await removeItem(room, item);
      removed = true;
    }
    if (removed) broadcast(room, 'snapshot', snapshot(room));
  };
  const register = (profile) => {
    const client = { ...profile, streams: new Set(), online: false, lastActive: Date.now() };
    clients.set(client.id, client);
    tokens.set(client.tokenHash, client);
    return client;
  };
  const digest = (token) => createHash('sha256').update(token).digest('hex');
  function lookupDevice(token) {
    if (typeof token !== 'string' || !/^[a-zA-Z0-9_-]{43}$/.test(token)) return null;
    const hash = digest(token);
    if (tokens.has(hash)) return tokens.get(hash);
    const device = store.findDevice(hash);
    if (!device) return null;
    return tokens.get(hash) || register(device);
  }
  function auth(req, url, queryAllowed = false) {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : (queryAllowed ? url.searchParams.get('token') : '');
    const client = lookupDevice(token);
    if (!client) throw new HttpError(401, '连接已失效，请重新加入空间', 'UNAUTHORIZED');
    client.lastActive = Date.now();
    return client;
  }
  function requireCurrentDevice(client) {
    if (store.findDevice(client.tokenHash)?.id !== client.id) {
      throw new HttpError(401, '设备身份已失效，请重新加入', 'UNAUTHORIZED');
    }
  }
  const findItem = (client, id, ownerOnly = false) => {
    requireCurrentDevice(client);
    const item = roomFor(client.room).items.get(id);
    if (!item || expired(item)) throw new HttpError(404, '内容不存在或已过期', 'NOT_FOUND');
    if (ownerOnly && item.senderId !== client.id) throw new HttpError(403, '只有发送者可以操作此传输', 'FORBIDDEN');
    return item;
  };
  const publishedConfig = () => ({ maxFileSize: config.maxFileSize, chunkSize: config.chunkSize, retentionHours: config.retentionHours });
  const knownHosts = new Set(['localhost', '127.0.0.1', '::1', os.hostname().toLowerCase(), config.host.toLowerCase()]);

  async function createItem(client, type, body) {
    requireCurrentDevice(client);
    const room = client.room;
    const state = roomFor(room);
    const key = client.id + ':' + type + ':' + requestKey(body.requestId);
    const previous = state.items.get(state.requests.get(key));
    if (previous && !expired(previous)) return { status: 200, item: previous };
    if (previous?.locked) throw new HttpError(409, '文件正在写入，请稍后重试', 'UPLOAD_BUSY', { offset: previous.offset });
    if (previous || state.items.size >= config.maxItems) await removeExpiredItems(room, state);
    if (state.items.size >= config.maxItems) {
      throw new HttpError(507, '记录已达上限，请先删除不需要的内容或切换空间。', 'ROOM_FULL');
    }
    const item = {
      id: randomUUID(), type, senderId: client.id, senderName: client.name,
      createdAt: new Date().toISOString(), expiresAt: expiry(type === 'file'),
      status: type === 'text' ? 'ready' : 'uploading', receipts: [], requestKey: key,
    };
    if (type === 'text') item.text = textValue(body.text, 10_000, '消息');
    else {
      const name = Buffer.from(textValue(body.name, 255, '文件名').replace(/[\r\n]/g, ' '), 'utf8').toString('utf8');
      const size = body.size;
      if (!Number.isSafeInteger(size) || size < 0) throw new HttpError(400, '文件大小无效', 'INVALID_SIZE');
      if (size > config.maxFileSize) throw new HttpError(413, '文件超出单文件大小限制', 'FILE_TOO_LARGE');
      if (reservedBytes + size > config.maxStorageBytes) {
        for (const [name, roomState] of rooms) {
          await removeExpiredItems(name, roomState);
          if (reservedBytes + size <= config.maxStorageBytes) break;
        }
        if (reservedBytes + size > config.maxStorageBytes) throw new HttpError(507, '存储空间不足，请删除不再需要的文件。', 'STORAGE_FULL');
      }
      const mime = typeof body.mime === 'string' && body.mime.length <= 127 && /^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(body.mime)
        ? body.mime.toLowerCase() : 'application/octet-stream';
      Object.assign(item, { name, size, mime, offset: 0, filePath: store.filePath(item.id), reserved: true });
      const handle = await fs.open(item.filePath, 'wx', 0o600);
      await handle.close();
    }
    try { await store.saveItem(room, item); }
    catch (error) {
      if (item.reserved) await store.removeFile(item.id);
      throw error;
    }
    if (item.reserved) reservedBytes += item.size;
    state.items.set(item.id, item);
    state.requests.set(key, item.id);
    if (type === 'file') {
      for (const stream of client.streams) send(stream, 'transfer-created', { requestId: body.requestId, id: item.id });
    }
    itemEvent(room, item);
    return { status: 201, item };
  }

  async function handler(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self'; font-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      if (closing) throw new HttpError(503, '服务正在关闭，请稍后重试', 'SHUTTING_DOWN');
      let url;
      try { url = new URL(req.url, `http://${req.headers.host}`); } catch { throw new HttpError(400, '请求地址无效'); }
      const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      const localAddress = req.socket.localAddress?.replace(/^::ffff:/, '');
      const localAccess = isLoopback(req.socket.remoteAddress) && (hostname === 'localhost' || isLoopback(hostname));
      if (!knownHosts.has(hostname) && hostname !== localAddress) {
        const current = serviceAddresses(server, options.networkInterfaces);
        if (!current.addresses.includes(url.origin)) throw new HttpError(403, '请使用本机或局域网 IP 地址访问服务', 'INVALID_HOST');
      }
      if (req.headers.origin && req.headers.origin !== url.origin) throw new HttpError(403, '不允许跨站请求', 'INVALID_ORIGIN');
      if (req.method === 'OPTIONS') throw new HttpError(405, '不允许跨站请求', 'METHOD_NOT_ALLOWED');

      if (req.method === 'GET' && url.pathname === '/api/info') {
        const { addresses, interfaces, port } = serviceAddresses(server, options.networkInterfaces);
        return json(res, 200, { ...identity, addresses, interfaces, port, localAccess, ...publishedConfig(), version: VERSION });
      }
      if (!['GET', 'HEAD', 'PUT'].includes(req.method)) {
        const key = req.socket.remoteAddress || 'unknown';
        const current = rates.get(key);
        const bucket = !current || current.until < Date.now() ? { count: 0, until: Date.now() + 60_000 } : current;
        rates.set(key, bucket);
        if (++bucket.count > 1500) throw new HttpError(429, '请求过于频繁，请稍后重试', 'RATE_LIMITED');
      }
      if (req.method === 'POST' && url.pathname === '/api/join') {
        const body = await readJson(req);
        if (body.serverId !== undefined && body.serverId !== identity.serverId) {
          throw new HttpError(409, '电脑标识已变化，请重新确认连接', 'SERVER_CHANGED', identity);
        }
        const { client, token } = await commit(async () => {
          let token = body.token;
          let client = lookupDevice(token);
          if (token !== undefined && token !== null && token !== '' && !client) {
            throw new HttpError(401, '此设备已被忘记，请主动重新加入', 'DEVICE_FORGOTTEN', { ...identity, remembered: false });
          }
          const name = textValue(body.name, 40, '设备名称');
          const room = body.room === 'lobby' || !body.room ? 'lobby' : String(body.room).trim().toUpperCase();
          if (room !== 'lobby' && !/^[A-Z0-9]{6}$/.test(room)) throw new HttpError(400, '空间码需要 6 位大写字母或数字', 'INVALID_ROOM');
          const lastSeen = new Date().toISOString();
          // A device has a separate identity per space. Switching one tab cannot move another.
          if (!client || client.room !== room) {
            if (store.deviceCount >= 2000) throw new HttpError(503, '已记住的设备过多，请先忘记不再使用的设备', 'CLIENT_LIMIT');
            token = randomBytes(32).toString('base64url');
            const profile = { ...identity, id: randomUUID(), name, room, mobile: Boolean(body.mobile), tokenHash: digest(token), lastSeen };
            await store.saveDevice(profile);
            client = register(profile);
          } else {
            const mobile = typeof body.mobile === 'boolean' ? body.mobile : client.mobile;
            const changed = client.name !== name || client.mobile !== mobile;
            await store.saveDevice({ ...client, name, mobile, lastSeen });
            Object.assign(client, identity, { name, mobile, lastSeen });
            if (changed && client.online) presence(room);
          }
          markOnline(client);
          markOfflineLater(client);
          broadcast(room, 'devices-changed', {});
          return { client, token };
        });
        return json(res, 200, { ...identity, client: clientView(client), token, config: { ...publishedConfig(), localAccess }, snapshot: snapshot(client.room) });
      }
      if (url.pathname === '/api/events' && req.method === 'GET') {
        const client = auth(req, url, true);
        if (closing || res.destroyed) return res.end();
        if (client.streams.size >= 4) {
          const first = client.streams.values().next().value;
          first.end();
          client.streams.delete(first);
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        res.write('retry: 2000\n\n');
        client.streams.add(res);
        markOnline(client);
        send(res, 'snapshot', snapshot(client.room));
        res.on('close', () => {
          client.streams.delete(res);
          if (!client.streams.size) markOfflineLater(client);
        });
        return;
      }
      if (url.pathname.startsWith('/api/')) {
        const download = /^\/api\/files\/([^/]+)$/.exec(url.pathname);
        const client = auth(req, url, Boolean(download));
        const currentRoom = client.room;
        const commitForClient = (action) => commit(() => { requireCurrentDevice(client); return action(); });
        const deviceDeletion = /^\/api\/devices\/([^/]+)$/.exec(url.pathname);
        if ((req.method === 'GET' && url.pathname === '/api/devices') || (req.method === 'DELETE' && deviceDeletion)) {
          if (!localAccess) throw new HttpError(403, '只有本机可以管理已记住的设备', 'FORBIDDEN');
          if (req.method === 'GET') {
            const devices = store.listDevices(currentRoom).map(({ id, name, room, mobile, lastSeen }) => ({
              id, name, room, mobile, online: Boolean(clients.get(id)?.online), lastSeen,
            }));
            return json(res, 200, { devices });
          }
          if (deviceDeletion[1] === client.id) throw new HttpError(400, '不能忘记当前设备', 'OWN_DEVICE');
          await commitForClient(async () => {
            const device = await store.removeDevice(deviceDeletion[1], currentRoom);
            if (!device) throw new HttpError(404, '设备不存在', 'NOT_FOUND');
            const target = clients.get(device.id);
            tokens.delete(device.tokenHash);
            clients.delete(device.id);
            if (target) {
              clearTimeout(target.offlineTimer);
              for (const stream of target.streams) stream.end();
              target.streams.clear();
            }
            presence(currentRoom);
            broadcast(currentRoom, 'devices-changed', {});
          });
          return json(res, 200, { ok: true });
        }
        if (req.method === 'GET' && url.pathname === '/api/snapshot') {
          markOnline(client);
          markOfflineLater(client);
          return json(res, 200, snapshot(currentRoom));
        }
        if (req.method === 'PATCH' && url.pathname === '/api/profile') {
          const name = textValue((await readJson(req)).name, 40, '设备名称');
          await commitForClient(async () => {
            if (!store.findDevice(client.tokenHash)) throw new HttpError(401, '连接已失效，请重新加入空间', 'UNAUTHORIZED');
            await store.saveDevice({ ...client, name });
            client.name = name;
            presence(currentRoom);
            broadcast(currentRoom, 'devices-changed', {});
          });
          return json(res, 200, { client: clientView(client) });
        }
        if (req.method === 'POST' && ['/api/messages', '/api/transfers'].includes(url.pathname)) {
          const body = await readJson(req);
          const type = url.pathname === '/api/messages' ? 'text' : 'file';
          const result = await commitForClient(() => createItem(client, type, body));
          return json(res, result.status, { item: publicItem(result.item) });
        }
        const transfer = /^\/api\/transfers\/([^/]+)(\/complete)?$/.exec(url.pathname);
        if (transfer) {
          const item = findItem(client, transfer[1], req.method !== 'GET');
          if (item.type !== 'file') throw new HttpError(404, '传输不存在', 'NOT_FOUND');
          if (req.method === 'GET' && !transfer[2]) return json(res, 200, { item: publicItem(item) });
          if (req.method === 'PUT' && !transfer[2]) {
            if (item.status !== 'uploading') throw new HttpError(409, '此传输已结束', 'TRANSFER_CLOSED', { offset: item.offset });
            if (item.locked) throw new HttpError(409, '文件正在写入，请稍后重试', 'UPLOAD_BUSY', { offset: item.offset });
            const rawOffset = url.searchParams.get('offset');
            const offset = Number(rawOffset);
            if (!rawOffset || !/^\d+$/.test(rawOffset) || !Number.isSafeInteger(offset) || offset !== item.offset) {
              throw new HttpError(409, '上传位置已变化，请继续重试', 'OFFSET_MISMATCH', { offset: item.offset });
            }
            if (Number(req.headers['content-length']) > config.chunkSize) throw new HttpError(413, '上传分块过大', 'CHUNK_TOO_LARGE');
            item.locked = true;
            let handle;
            let written = 0;
            try {
              handle = await fs.open(item.filePath, 'r+');
              for await (const chunk of req) {
                requireCurrentDevice(client);
                if (written + chunk.length > config.chunkSize || offset + written + chunk.length > item.size) throw new HttpError(413, '上传分块超出允许范围', 'CHUNK_TOO_LARGE');
                let cursor = 0;
                while (cursor < chunk.length) {
                  const { bytesWritten } = await handle.write(chunk, cursor, chunk.length - cursor, offset + written + cursor);
                  if (!bytesWritten) throw new Error('Unable to write upload chunk');
                  cursor += bytesWritten;
                }
                written += chunk.length;
              }
              if (!written) throw new HttpError(400, '上传分块不能为空', 'EMPTY_CHUNK');
              await handle.sync();
              const progress = { offset: offset + written, expiresAt: expiry(true) };
              await commitForClient(async () => {
                await store.saveItem(currentRoom, { ...item, ...progress });
                Object.assign(item, progress);
              });
            } catch (error) {
              if (handle) await handle.truncate(offset).catch(() => {});
              throw error;
            } finally {
              if (handle) await handle.close().catch(() => {});
              item.locked = false;
            }
            itemEvent(currentRoom, item);
            return json(res, 200, { offset: item.offset, item: publicItem(item) });
          }
          const complete = req.method === 'POST' && transfer[2];
          const cancel = req.method === 'DELETE' && !transfer[2];
          if (complete || cancel) {
            if (complete) await readJson(req);
            await commitForClient(async () => {
              findItem(client, item.id, true);
              if (item.locked) throw new HttpError(409, '文件正在写入，请稍后重试', 'UPLOAD_BUSY', { offset: item.offset });
              const status = complete ? 'ready' : 'cancelled';
              if (item.status === status) return;
              if (item.status !== 'uploading') throw new HttpError(409, '传输已结束', 'TRANSFER_CLOSED', { item: publicItem(item) });
              if (complete && item.offset !== item.size) throw new HttpError(409, '文件尚未上传完成，请继续重试', 'UPLOAD_INCOMPLETE', { offset: item.offset });
              item.locked = true;
              try {
                const change = { status, expiresAt: expiry(!complete) };
                await store.saveItem(currentRoom, { ...item, ...change });
                Object.assign(item, change);
                if (cancel) {
                  reservedBytes -= item.size;
                  item.reserved = false;
                  await store.removeFile(item.id);
                }
                itemEvent(currentRoom, item);
              } finally { item.locked = false; }
            });
            return json(res, 200, { item: publicItem(item) });
          }
        }
        const receipt = /^\/api\/items\/([^/]+)\/receipt$/.exec(url.pathname);
        if (receipt && req.method === 'POST') {
          await readJson(req);
          const item = await commit(async () => {
            const item = findItem(client, receipt[1]);
            if (item.senderId === client.id) throw new HttpError(400, '无需确认自己发送的内容', 'OWN_RECEIPT');
            if (item.status !== 'ready') throw new HttpError(409, '内容尚不可接收', 'NOT_READY');
            if (item.receipts.some((entry) => entry.clientId === client.id)) return item;
            const receipts = [...item.receipts, { clientId: client.id, name: client.name, at: new Date().toISOString() }];
            await store.saveItem(currentRoom, { ...item, receipts });
            item.receipts = receipts;
            itemEvent(currentRoom, item);
            return item;
          });
          return json(res, 200, { item: publicItem(item) });
        }
        const deletion = /^\/api\/items\/([^/]+)$/.exec(url.pathname);
        if (deletion && req.method === 'DELETE') {
          await commit(async () => {
            const item = findItem(client, deletion[1], !localAccess);
            if (item.locked || item.status === 'uploading') throw new HttpError(409, '请先完成或取消上传', 'UPLOAD_BUSY');
            await removeItem(currentRoom, item);
            broadcast(currentRoom, 'snapshot', snapshot(currentRoom));
          });
          return json(res, 200, { ok: true });
        }
        if (download && ['GET', 'HEAD'].includes(req.method)) {
          const item = findItem(client, download[1]);
          if (item.type !== 'file' || item.status !== 'ready') throw new HttpError(409, '文件尚不可下载', 'NOT_READY');
          const inline = url.searchParams.get('inline') === '1' && SAFE_IMAGES.has(item.mime);
          const asciiName = item.name.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
          const encodedName = encodeURIComponent(item.name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
          const headers = {
            'Content-Type': inline ? item.mime : 'application/octet-stream',
            'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
            'Accept-Ranges': 'bytes', 'Content-Length': item.size,
          };
          let start = 0;
          let end = item.size - 1;
          let status = 200;
          if (req.headers.range) {
            const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
            if (range && (range[1] || range[2])) {
              if (!range[1]) start = Math.max(0, item.size - Number(range[2]));
              else start = Number(range[1]);
              if (range[1] && range[2]) end = Math.min(end, Number(range[2]));
            }
            if (!range || (!range[1] && !range[2]) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= item.size) {
              res.setHeader('Content-Range', `bytes */${item.size}`);
              throw new HttpError(416, '请求的文件范围无效', 'INVALID_RANGE');
            }
            status = 206;
            headers['Content-Range'] = `bytes ${start}-${end}/${item.size}`;
            headers['Content-Length'] = end - start + 1;
          }
          await fs.access(item.filePath);
          res.writeHead(status, headers);
          if (req.method === 'HEAD' || !item.size) return res.end();
          const stream = createReadStream(item.filePath, { start, end });
          stream.on('error', () => res.destroy());
          res.on('close', () => stream.destroy());
          stream.pipe(res);
          return;
        }
        throw new HttpError(404, '接口不存在', 'NOT_FOUND');
      }
      if (req.method === 'GET' && url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
      const resource = PUBLIC_FILES.get(url.pathname);
      if (!resource || !['GET', 'HEAD'].includes(req.method)) throw new HttpError(404, '页面不存在', 'NOT_FOUND');
      let data;
      try { data = await fs.readFile(path.join(ROOT, 'public', resource[0])); }
      catch (error) { if (error.code === 'ENOENT') throw new HttpError(404, '页面文件不存在', 'NOT_FOUND'); throw error; }
      res.writeHead(200, { 'Content-Type': resource[1], 'Content-Length': data.length });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch (error) {
      if (res.headersSent || res.destroyed) { if (!res.destroyed) res.destroy(); return; }
      if (!(error instanceof HttpError)) console.error('[服务错误]', error.message);
      json(res, error.status || 500, { error: error.status ? error.message : '服务暂时不可用，请稍后重试', ...(error.code && error.status ? { code: error.code } : {}), ...(error.details || {}) });
    }
  }

  const activeHandlers = new Set();
  server = http.createServer((req, res) => {
    const task = handler(req, res);
    activeHandlers.add(task);
    task.then(() => activeHandlers.delete(task), () => {
      activeHandlers.delete(task);
      if (!res.destroyed) res.destroy();
    });
  });
  server.requestTimeout = 120_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 5000;
  server.maxHeadersCount = 64;
  const heartbeat = setInterval(() => {
    for (const client of clients.values()) {
      for (const stream of client.streams) send(stream, 'heartbeat', {});
    }
  }, 15_000);
  heartbeat.unref();
  async function sweepStore() {
    const now = Date.now();
    for (const [room, state] of rooms) {
      await removeExpiredItems(room, state, now);
      if (!state.items.size && ![...clients.values()].some((client) => client.room === room)) rooms.delete(room);
    }
    for (const [id, client] of clients) {
      if (client.online || now - client.lastActive < 3_600_000) continue;
      clients.delete(id);
      tokens.delete(client.tokenHash);
      clearTimeout(client.offlineTimer);
    }
    for (const [key, rate] of rates) if (rate.until < now) rates.delete(key);
  }
  const sweep = setInterval(() => {
    commit(sweepStore).catch((error) => console.error('[过期清理失败]', error.message));
  }, config.sweepIntervalMs);
  sweep.unref();
  let cleanupPromise;
  const cleanup = () => {
    clearInterval(heartbeat);
    clearInterval(sweep);
    for (const client of clients.values()) clearTimeout(client.offlineTimer);
    cleanupPromise ||= pending.then(releaseDirectory);
    return cleanupPromise;
  };
  server.on('close', () => {
    if (!closing) Promise.allSettled([...activeHandlers]).then(cleanup).catch((error) => console.error('[清理错误]', error.message));
  });
  let shutdownPromise;
  server.shutdown = () => shutdownPromise ||= (async () => {
    closing = true;
    for (const client of clients.values()) for (const stream of client.streams) stream.end();
    if (server.listening) {
      const closed = new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      // An unfinished request must not make Ctrl+C wait for the HTTP request timeout.
      const force = setTimeout(() => server.closeAllConnections(), config.shutdownGraceMs);
      force.unref();
      try { await closed; } finally { clearTimeout(force); }
    }
    // Complete pending writes and roll back interrupted chunks before releasing the directory.
    await Promise.allSettled([...activeHandlers]);
    await cleanup();
  })();
  server.lanConfig = { ...config, dataDir };
  return server;
}

async function main() {
  if (Number.parseInt(process.versions.node, 10) < 20) throw new Error('需要 Node.js 20 或更高版本。');
  const open = process.argv.includes('--open');
  const stop = process.argv.includes('--stop');
  if (stop || process.argv.includes('--background')) return runLauncher(stop, open);
  const server = await createLanServer();
  const { port, host, dataDir, retentionHours } = server.lanConfig;
  try {
    const candidates = process.env.PORT == null ? [port, 3211, 3212, 3213, 0] : [port];
    for (const candidate of candidates) {
      try {
        server.listen(candidate, host);
        await once(server, 'listening');
        server.lanConfig.port = server.address().port;
        break;
      } catch (error) {
        if (error.code !== 'EADDRINUSE' || candidate === candidates.at(-1)) throw error;
      }
    }
  } catch (error) {
    await server.shutdown();
    if (error.code === 'EADDRINUSE') throw new Error('端口 ' + port + ' 已被占用，请检查是否已启动或改用其他 PORT。');
    throw error;
  }
  const { local, addresses } = serviceAddresses(server);
  console.log('邻传 · 局域网传输服务 v' + VERSION);
  console.log('本机访问 ' + local);
  for (const url of addresses) console.log('其他设备 ' + url);
  if (!addresses.length) console.log('暂无局域网地址，请检查网络连接和 HOST 设置。');
  console.log('数据目录 ' + dataDir);
  console.log(retentionHours ? '已完成的内容保留 ' + retentionHours + ' 小时。' : '已完成的内容长期保存。');
  console.log('按 Ctrl+C 结束服务，重新启动后可继续查看。');
  process.send?.({ url: local });
  if (open) openBrowser(local);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    server.shutdown().catch((error) => { console.error(error.message); process.exitCode = 1; });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error('无法启动服务', error.message);
    process.send?.({ error: error.message });
    process.exitCode = 1;
  });
}
