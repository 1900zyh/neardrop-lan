import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { fork, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

export function dataDirectory(override = process.env.DATA_DIR) {
  if (override) return path.resolve(override);
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'NearDrop');
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'neardrop');
}

export function openBrowser(url) {
  const command = process.platform === 'win32' ? 'rundll32.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  const fallback = () => console.log('请手动打开 ' + url);
  const browser = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
  browser.once('error', fallback);
  browser.once('exit', (code) => { if (code) fallback(); });
  browser.unref();
}

// One local control socket per store also keeps two writers out of the same directory.
// The stop command never travels over the LAN listener.
function socketName(directory) {
  if (process.platform !== 'win32') return path.join(directory, 'neardrop.sock');
  const id = createHash('sha256').update(directory.toLowerCase()).digest('hex');
  return '\\\\.\\pipe\\neardrop-' + id;
}

async function control(directory, stop = false) {
  const headers = {};
  if (stop) headers['X-NearDrop-Control'] = await fs.readFile(path.join(directory, 'control.key'), 'utf8');
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: socketName(directory), method: stop ? 'POST' : 'GET', headers, agent: false }, (res) => {
      let content = '';
      res.on('data', (chunk) => { content += chunk; });
      res.on('error', reject);
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error('无法管理正在运行的邻传服务'));
        try { resolve(JSON.parse(content)); } catch (error) { reject(error); }
      });
    });
    req.setTimeout(3000, () => req.destroy(new Error('邻传服务响应超时')));
    req.on('error', (error) => {
      if (!stop && ['ENOENT', 'ECONNREFUSED'].includes(error.code)) resolve(null);
      else reject(error);
    });
    req.end();
  });
}

export async function claimDirectory(directory, getUrl, shutdown) {
  const socket = socketName(directory);
  const key = randomBytes(32).toString('hex');
  const listener = http.createServer((req, res) => {
    res.setHeader('Connection', 'close');
    if (req.method === 'GET') return res.end(JSON.stringify({ url: getUrl(), pid: process.pid }));
    if (req.method !== 'POST' || req.headers['x-neardrop-control'] !== key || !getUrl()) {
      res.writeHead(403).end();
      return;
    }
    res.end('{}', () => shutdown().catch((error) => console.error(error.message)));
  });
  const listen = () => new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(socket, () => {
      listener.off('error', reject);
      resolve();
    });
  });
  try { await listen(); }
  catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    // Unix can leave the socket behind after a power failure. Only unlink a dead socket.
    if (process.platform === 'win32' || await control(directory) || !(await fs.lstat(socket)).isSocket()) {
      throw new Error('此数据目录已有邻传服务在运行，请直接打开它或先结束旧服务。');
    }
    await fs.unlink(socket);
    await listen();
  }
  listener.unref();
  const release = () => new Promise((resolve) => {
    listener.close(resolve);
    listener.closeAllConnections();
  });
  try {
    await fs.writeFile(path.join(directory, 'control.key'), key, { mode: 0o600 });
    return release;
  } catch (error) {
    await release();
    throw error;
  }
}

async function startChild() {
  const child = fork(new URL('./server.js', import.meta.url), [], {
    detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  try {
    const result = await new Promise((resolve, reject) => {
      child.once('message', resolve);
      child.once('error', reject);
      child.once('exit', () => reject(new Error('服务未能启动，请运行 node server.js 查看详情。')));
    });
    if (result.error) throw new Error(result.error);
    return result.url;
  } finally {
    if (child.connected) child.disconnect();
    child.unref();
  }
}

// The desktop script may have started under MSIX file redirection. Windows can
// expose the same data through two paths, each with its own control pipe name.
async function findService(primary, expectedPid) {
  const directories = [primary];
  if (process.platform === 'win32' && !process.env.DATA_DIR && process.env.LOCALAPPDATA) {
    const cache = path.join(process.env.LOCALAPPDATA, 'Packages', 'OpenAI.Codex_2p2nqsd0c76g0',
      'LocalCache', 'Local', 'NearDrop', 'neardrop-v1');
    try {
      const alternate = await fs.realpath(cache);
      if (alternate.toLowerCase() !== primary.toLowerCase()) directories.push(alternate);
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    }
  }
  for (const directory of directories) {
    const current = await control(directory);
    if (current && (!expectedPid || current.pid === expectedPid)) return { directory, current };
  }
  if (expectedPid) throw new Error('无法确认原快船服务的状态，请稍后重试。');
  return { directory: primary, current: null };
}

export async function runLauncher(stop, open) {
  const root = path.join(dataDirectory(), 'neardrop-v1');
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const target = process.argv.find(arg => arg.startsWith('--expect-pid='));
  const expectedPid = target && Number(target.slice('--expect-pid='.length));
  if (target && (!Number.isSafeInteger(expectedPid) || expectedPid <= 0)) throw new Error('无效的快船服务进程号。');
  let { directory, current } = await findService(await fs.realpath(root), expectedPid);
  if (stop) {
    if (!current) return console.log('邻传服务已停止。');
    await control(directory, true);
    for (let i = 0; i < 100; i++) {
      await delay(100);
      if ((await control(directory))?.pid !== current.pid) return console.log('邻传已停止，传输记录已保留。');
    }
    throw new Error('服务正在完成写入，请稍后再检查。');
  }
  for (let i = 0; current && !current.url && i < 100; i++) {
    await delay(100);
    current = await control(directory);
  }
  let url = current?.url;
  if (expectedPid && (!url || current.pid !== expectedPid)) throw new Error('快船服务已退出或正在关闭。');
  if (!url) {
    try { url = await startChild(); }
    catch (error) {
      // Another launcher may have claimed the directory between the first check and fork.
      for (let i = 0; i < 100; i++) {
        const started = await control(directory);
        if (started?.url) { url = started.url; break; }
        await delay(100);
      }
      if (!url) throw error;
    }
  }
  if (!url) throw new Error('服务正在启动，请稍后重试。');
  const active = await control(directory);
  if (!active?.url || active.url !== url || !Number.isSafeInteger(active.pid) || active.pid < 1 ||
      (expectedPid && active.pid !== expectedPid)) throw new Error('快船服务状态已更改，请重新打开。');
  console.log(active.pid);
  console.log(process.argv.includes('--desktop-status') ? url : '邻传已在后台运行 ' + url);
  if (open) openBrowser(url);
}
