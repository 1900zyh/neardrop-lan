import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const ROOM = /^(lobby|[A-Z0-9]{6})$/;
const TOKEN_HASH = /^[a-f0-9]{64}$/;
const SERVER_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

async function serverIdentity(filename) {
  const read = async () => {
    const stat = await fs.lstat(filename);
    if (!stat.isFile() || stat.size > 4096) throw new Error('电脑标识文件格式无效');
    const stored = JSON.parse(await fs.readFile(filename, 'utf8'));
    if (stored?.version !== 1 || typeof stored.id !== 'string' || !SERVER_UUID.test(stored.id)) {
      throw new Error('电脑标识必须是有效的 UUID');
    }
    return stored.id;
  };
  try { return await read(); }
  catch (error) {
    if (error.code !== 'ENOENT') throw new Error('无法读取电脑标识，已保留原文件 ' + filename, { cause: error });
  }
  const id = randomUUID();
  let handle;
  try { handle = await fs.open(filename, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') return read();
    throw error;
  }
  try {
    await handle.writeFile(JSON.stringify({ version: 1, id }));
    await handle.sync();
  } finally { await handle.close(); }
  return id;
}

// Replace a single record, never rewrite the entire history for one upload chunk.
async function writeJson(target, data) {
  const temporary = target + '.' + randomUUID() + '.tmp';
  const handle = await fs.open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(data));
      await handle.sync();
    } finally { await handle.close(); }
    await fs.rename(temporary, target);
  } catch (error) {
    await fs.unlink(temporary).catch(() => {});
    throw error;
  }
}

function validRecord(item) {
  if (!item || !UUID.test(item.id) || !UUID.test(item.senderId) || typeof item.senderName !== 'string'
    || !Number.isFinite(Date.parse(item.createdAt)) || !(item.expiresAt === null || Number.isFinite(Date.parse(item.expiresAt)))
    || typeof item.requestKey !== 'string' || !item.requestKey.startsWith(item.senderId + ':' + item.type + ':')
    || !Array.isArray(item.receipts) || !item.receipts.every((entry) => UUID.test(entry?.clientId)
      && typeof entry.name === 'string' && Number.isFinite(Date.parse(entry.at)))) return false;
  if (item.type === 'text') return typeof item.text === 'string' && item.status === 'ready';
  return item.type === 'file' && typeof item.name === 'string' && typeof item.mime === 'string'
    && Number.isSafeInteger(item.size) && Number.isSafeInteger(item.offset) && item.offset >= 0 && item.offset <= item.size
    && ['uploading', 'ready', 'cancelled'].includes(item.status) && (item.status !== 'ready' || item.offset === item.size);
}

export function expired(item, now = Date.now()) {
  return item.expiresAt !== null && Date.parse(item.expiresAt) <= now;
}

export async function openStore(directory) {
  const records = path.join(directory, 'records');
  const files = path.join(directory, 'files');
  const devices = path.join(directory, 'devices');
  const corrupt = path.join(directory, 'corrupt');
  for (const folder of [records, files, devices, corrupt]) {
    await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    if (!(await fs.lstat(folder)).isDirectory()) throw new Error('数据目录不可用 ' + folder);
  }
  const serverId = await serverIdentity(path.join(directory, 'server-id.json'));
  const remembered = new Map();
  const deviceIds = new Map();
  const diagnostics = [];
  const devicePath = (hash) => {
    if (typeof hash !== 'string' || !TOKEN_HASH.test(hash)) throw new Error('设备记录文件名无效');
    return path.join(devices, hash + '.json');
  };
  const validDevice = (data) => data?.version === 1 && typeof data.id === 'string' && UUID.test(data.id)
    && typeof data.room === 'string' && ROOM.test(data.room)
    && typeof data.name === 'string' && data.name.trim().length > 0 && data.name.length <= 40
    && (data.mobile === undefined || typeof data.mobile === 'boolean')
    && (data.lastSeen == null || (typeof data.lastSeen === 'string' && Number.isFinite(Date.parse(data.lastSeen))))
    && ((data.service === undefined && data.serverId === undefined)
      || (data.service === 'neardrop' && data.serverId === serverId));
  for (const entry of await fs.readdir(devices, { withFileTypes: true })) {
    const tokenHash = entry.name.slice(0, -5);
    let reason;
    let data;
    if (!entry.isFile() || !entry.name.endsWith('.json') || !TOKEN_HASH.test(tokenHash)) reason = '设备记录文件名或类型无效';
    else {
      try { data = JSON.parse(await fs.readFile(devicePath(tokenHash), 'utf8')); }
      catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        reason = '设备记录无法解析';
      }
      if (!reason && (!validDevice(data) || deviceIds.has(data.id))) reason = '设备记录格式、电脑绑定或标识无效';
    }
    if (reason) {
      const filename = path.join(devices, entry.name);
      diagnostics.push({ reason, path: filename, message: reason + '，已忽略并保留原文件 ' + filename });
      continue;
    }
    const { id, name, room, service, serverId: binding, lastSeen } = data;
    remembered.set(tokenHash, { id, name, room, mobile: Boolean(data.mobile), tokenHash, service, serverId: binding, lastSeen: lastSeen ?? null });
    deviceIds.set(id, tokenHash);
  }

  const recordPath = (id) => path.join(records, id + '.json');
  const filePath = (id) => path.join(files, id + '.bin');
  async function saveItem(room, item) {
    const { filePath: diskPath, locked, reserved, ...data } = item;
    await writeJson(recordPath(item.id), { version: 1, room, item: data });
  }
  async function saveDevice({ id, name, room, mobile, tokenHash, lastSeen }) {
    const target = devicePath(tokenHash);
    const data = { version: 1, id, name, room, mobile: Boolean(mobile), service: 'neardrop', serverId, lastSeen: lastSeen ?? null };
    if (!validDevice(data) || (deviceIds.has(id) && deviceIds.get(id) !== tokenHash)
      || (remembered.has(tokenHash) && remembered.get(tokenHash).id !== id)) throw new Error('设备记录无效');
    await writeJson(target, data);
    const { version, ...profile } = data;
    remembered.set(tokenHash, { ...profile, tokenHash });
    deviceIds.set(id, tokenHash);
  }
  function findDevice(tokenHash) {
    const device = typeof tokenHash === 'string' && TOKEN_HASH.test(tokenHash) && remembered.get(tokenHash);
    return device ? { ...device } : null;
  }
  function listDevices(room) {
    return [...remembered.values()].filter((device) => room === undefined || device.room === room).map((device) => ({ ...device }));
  }
  async function removeDevice(id, room) {
    const tokenHash = deviceIds.get(id);
    const device = remembered.get(tokenHash);
    if (!device || device.room !== room) return null;
    await fs.unlink(devicePath(tokenHash));
    remembered.delete(tokenHash);
    deviceIds.delete(id);
    return { ...device };
  }
  async function removeFile(id) {
    try { await fs.unlink(filePath(id)); }
    catch (error) {
      if (error.code !== 'ENOENT') console.error('文件将在下次启动时重试清理', id, error.message);
    }
  }
  async function removeItem(item) {
    // Commit the deletion first. A crash can only leave an unreferenced payload.
    await fs.unlink(recordPath(item.id));
    if (item.type === 'file') await removeFile(item.id);
  }

  async function quarantine(recordFile, payloadFile, reason, id) {
    const folder = path.join(corrupt, String(Date.now()) + '-' + (id || 'unknown') + '-' + randomUUID());
    await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    const move = async (source) => {
      if (!source) return null;
      const target = path.join(folder, path.basename(source));
      try { await fs.rename(source, target); return target; }
      catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
    };
    const movedRecord = await move(recordFile);
    const movedPayload = await move(payloadFile);
    await writeJson(path.join(folder, 'diagnostic.json'), {
      version: 1,
      id: id || null,
      reason,
      recordedAt: new Date().toISOString(),
      record: movedRecord && path.basename(movedRecord),
      payload: movedPayload && path.basename(movedPayload),
    });
    const message = reason + (id ? '（' + id + '）' : '') + '，已隔离到 ' + folder;
    diagnostics.push({ id: id || null, reason, path: folder, message });
    return folder;
  }

  const saved = [];
  const referenced = new Set();
  for (const entry of await fs.readdir(records, { withFileTypes: true })) {
    const id = entry.name.slice(0, -5);
    if (!entry.name.endsWith('.json') || !UUID.test(id)) continue;
    if (!entry.isFile()) throw new Error('传输记录路径异常 ' + entry.name);
    let record;
    try { record = JSON.parse(await fs.readFile(recordPath(id), 'utf8')); }
    catch {
      await quarantine(recordPath(id), filePath(id), '传输记录无法解析', id);
      continue;
    }
    const { room, item } = record;
    if (record.version !== 1 || !ROOM.test(room) || !validRecord(item) || item.id !== id) {
      await quarantine(recordPath(id), filePath(id), '无法识别传输记录', id);
      continue;
    }
    if (expired(item)) {
      await removeItem(item);
      continue;
    }
    delete item.locked;
    delete item.filePath;
    delete item.reserved;
    if (item.type === 'file' && item.status !== 'cancelled') {
      item.filePath = filePath(id);
      const stat = await fs.lstat(item.filePath).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (!stat?.isFile() || stat.size < item.offset || (item.status === 'ready' && stat.size !== item.size)) {
        await quarantine(recordPath(id), stat?.isFile() ? item.filePath : null, '文件缺失或长度不符', id);
        continue;
      }
      referenced.add(id);
      // Only bytes acknowledged after both fsync and a metadata commit may be resumed.
      if (stat.size > item.offset) await fs.truncate(item.filePath, item.offset);
      item.reserved = true;
    }
    saved.push({ room, item });
  }
  // An interrupted create/delete can leave files without metadata. Only reclaim
  // the exact names this version generates in its dedicated payload directory.
  for (const entry of await fs.readdir(files, { withFileTypes: true })) {
    const id = entry.name.slice(0, -4);
    if (entry.isFile() && entry.name.endsWith('.bin') && UUID.test(id) && !referenced.has(id)) await removeFile(id);
  }
  saved.sort((a, b) => a.item.createdAt.localeCompare(b.item.createdAt));
  return {
    saved, diagnostics, serverId, saveItem, removeItem, filePath, removeFile, findDevice, saveDevice, listDevices, removeDevice,
    get deviceCount() { return remembered.size; },
  };
}
