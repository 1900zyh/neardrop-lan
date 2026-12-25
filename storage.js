import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const ROOM = /^(lobby|[A-Z0-9]{6})$/;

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

  const recordPath = (id) => path.join(records, id + '.json');
  const filePath = (id) => path.join(files, id + '.bin');
  async function saveItem(room, item) {
    const { filePath: diskPath, locked, reserved, ...data } = item;
    await writeJson(recordPath(item.id), { version: 1, room, item: data });
  }
  function saveDevice({ id, name, room, mobile, tokenHash }) {
    return writeJson(path.join(devices, tokenHash + '.json'), { version: 1, id, name, room, mobile });
  }
  async function findDevice(tokenHash) {
    let data;
    try { data = JSON.parse(await fs.readFile(path.join(devices, tokenHash + '.json'), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (data?.version !== 1 || !UUID.test(data.id) || !ROOM.test(data.room) || typeof data.name !== 'string') {
      throw new Error('设备记录损坏，已保留原文件。');
    }
    return { id: data.id, name: data.name, room: data.room, mobile: data.mobile, tokenHash };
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

  const diagnostics = [];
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
  return { saved, diagnostics, saveItem, removeItem, filePath, removeFile, findDevice, saveDevice };
}
