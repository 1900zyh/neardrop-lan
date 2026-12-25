'use strict';

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const storage = {
  get(key, session = false) { try { return (session ? sessionStorage : localStorage).getItem(key); } catch { return null; } },
  read(key, session = false) { try { return JSON.parse(this.get(key, session)); } catch { return null; } },
  set(key, value, session = false) {
    try {
      const target = session ? sessionStorage : localStorage;
      if (value === null) target.removeItem(key);
      else target.setItem(key, value);
      return true;
    } catch { return false; }
  },
};
function uniqueId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
function escapeHtml(value) { return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]); }
function icon(name) { return `<svg aria-hidden="true"><use href="/icons.svg#${name}"/></svg>`; }
function formatBytes(value) {
  if (value < 1) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const index = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  const amount = value / 1024 ** index;
  const digits = index && amount < 10 ? 1 : 0;
  return `${Number(amount.toFixed(digits))} ${units[index]}`;
}

const timeFormatter = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
function formatTime(value) {
  const date = new Date(value);
  const today = date.toDateString() === new Date().toDateString();
  const time = timeFormatter.format(date);
  if (today) return time;
  const year = date.getFullYear() === new Date().getFullYear() ? '' : `${date.getFullYear()}/`;
  return `${year}${date.getMonth() + 1}/${date.getDate()} ${time}`;
}

function localDevice() {
  const ua = navigator.userAgent;
  const tablet = /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  let system = '电脑';
  if (tablet) system = 'iPad';
  else if (/iPhone/.test(ua)) system = 'iPhone';
  else if (/Android/.test(ua)) system = 'Android';
  else if (/Mac/.test(ua)) system = 'macOS';
  else if (/Windows/.test(ua)) system = 'Windows';
  else if (/Linux/.test(ua)) system = 'Linux';
  let browser = '浏览器';
  if (/Edg/.test(ua)) browser = 'Edge';
  else if (/Firefox|FxiOS/.test(ua)) browser = 'Firefox';
  else if (/Chrome|CriOS/.test(ua)) browser = 'Chrome';
  else if (/Safari/.test(ua)) browser = 'Safari';
  return { system, browser, mobile: tablet || /iPhone|Android/.test(ua) };
}

const device = localDevice();
function defaultName() {
  const names = { iPhone: '我的 iPhone', iPad: '我的 iPad', Android: '我的手机', macOS: '我的 Mac' };
  return `${names[device.system] || '我的电脑'} · ${uniqueId().slice(0, 4).toUpperCase()}`;
}

const requestedRoom = new URL(location.href).searchParams.get('room')?.toUpperCase();
const roomCode = /^[A-Z0-9]{6}$/;
const historyPageSize = 40;
const state = {
  room: roomCode.test(requestedRoom || '') ? requestedRoom : 'lobby',
  name: storage.get('neardrop-name'), client: null, token: null, revision: 0,
  clients: [], items: new Map(), tasks: new Map(), drafts: new Map(), sessions: new Map(),
  config: { maxFileSize: 2 * 1024 ** 3, chunkSize: 1024 ** 2, retentionHours: 0 },
  info: null, loadingInfo: false, inviteBase: null, preferredAddress: storage.get('neardrop-network'),
  online: false, polling: false, historyLimit: historyPageSize, deletingId: null,
  joining: false, reconnectTimer: null, reconnectAttempt: 0,
  filter: 'all', tab: 'file', running: 0, maxConcurrent: 2, renderFrame: null,
  sendingMessage: false, pendingMessage: null,
};

function savedSession(room) {
  const key = `neardrop-session:${room}`;
  const entries = [state.sessions.get(room), storage.read(key), storage.read(key, true), storage.read('neardrop-session', true)];
  return entries.find((entry) => entry?.client?.room === room && typeof entry.client.id === 'string'
    && typeof entry.token === 'string' && entry.token);
}

function recentRooms() {
  const codes = storage.read('neardrop-recent');
  return Array.isArray(codes) ? codes.filter((code) => typeof code === 'string' && roomCode.test(code)).slice(0, 6) : [];
}

function renderRecentRooms() {
  const rooms = recentRooms().filter((room) => room !== state.room);
  $('#recent-rooms').hidden = !rooms.length;
  const list = $('#recent-room-list');
  list.textContent = '';
  for (const room of rooms) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.room = room;
    button.textContent = room;
    button.setAttribute('aria-label', `返回空间 ${room}`);
    list.append(button);
  }
}

function saveSession() {
  const key = `neardrop-session:${state.room}`;
  const session = { client: state.client, token: state.token };
  state.sessions.set(state.room, session);
  if (!storage.set(key, JSON.stringify(session))) storage.set(key, JSON.stringify(session), true);
  storage.set('neardrop-name', state.name);
  if (state.room !== 'lobby') {
    const codes = [state.room, ...recentRooms().filter((room) => room !== state.room)];
    storage.set('neardrop-recent', JSON.stringify(codes.slice(0, 6)));
  }
}

function restoreDraft() {
  const key = `neardrop-draft:${state.room}`;
  // Prefer the current tab's edits when a second tab has its own draft in this space.
  const draft = state.drafts.get(state.room) || storage.read(key, true) || storage.read(key);
  const text = typeof draft?.value === 'string' ? draft.value.slice(0, $('#message-input').maxLength) : '';
  $('#message-input').value = text;
  state.pendingMessage = text && draft.pending?.text === text.trim() && typeof draft.pending.requestId === 'string'
    ? { text: text.trim(), requestId: draft.pending.requestId } : null;
  if (text) state.drafts.set(state.room, draft);
  updateComposer();
}

function saveDraft() {
  const value = $('#message-input').value;
  if (value.trim() !== state.pendingMessage?.text) state.pendingMessage = null;
  const key = `neardrop-draft:${state.room}`;
  if (value) {
    const draft = { value, pending: state.pendingMessage };
    state.drafts.set(state.room, draft);
    const serialized = JSON.stringify(draft);
    storage.set(key, serialized, true);
    storage.set(key, serialized);
  } else {
    // A successful send in one tab must not erase a different tab's newer draft.
    const previous = state.drafts.get(state.room);
    if (previous && storage.get(key) === JSON.stringify(previous)) storage.set(key, null);
    storage.set(key, null, true);
    state.drafts.delete(state.room);
  }
  updateComposer();
}

state.name = state.name || savedSession(state.room)?.client?.name || defaultName();

function toast(message, error = false) {
  const region = $('#toast-region');
  const parent = $('dialog[open]') || document.body;
  if (region.parentNode !== parent) {
    region.textContent = '';
    parent.append(region);
  }
  if (!error) region.querySelector('.toast:not(.error)')?.remove();
  const element = document.createElement('div');
  element.className = `toast${error ? ' error' : ''}`;
  element.innerHTML = icon(error ? 'alert' : 'check');
  element.append(document.createTextNode(message));
  region.append(element);
  while (region.childElementCount > 3) region.firstElementChild.remove();
  setTimeout(() => element.remove(), error ? 5000 : 3000);
}

async function api(path, options = {}, timeoutMs = 20_000) {
  const authenticated = state.token && path !== '/api/join' && path !== '/api/info';
  const headers = { ...(authenticated ? { Authorization: `Bearer ${state.token}` } : {}), ...options.headers };
  if (options.body && typeof options.body !== 'string') {
    headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(options.body);
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  let data;
  try {
    response = await fetch(path, { ...options, headers, signal: controller.signal });
    data = await response.json();
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('请求超时，请检查网络后重试');
    if (error.name === 'SyntaxError') throw new Error('服务响应不完整，请重试');
    throw new Error('网络连接中断，请检查网络后重试');
  } finally {
    clearTimeout(timeout);
  }
  if (!response.ok) {
    const error = new Error(data.error || `请求失败（${response.status}）`);
    error.status = response.status;
    error.code = data.code;
    error.item = data.item;
    throw error;
  }
  return data;
}

function updateConnectionLabel(status) {
  const connection = $('#connection');
  const online = state.polling ? '已连接 · 定时同步' : state.info && !state.inviteBase ? '本机已连接' : '局域网已连接';
  const labels = { online, connecting: '正在连接', offline: '连接中断' };
  connection.className = `connection ${status}`;
  connection.querySelector('span').textContent = labels[status];
  connection.title = labels[status];
}

function setConnection(status, reason = '连接中断') {
  state.online = status === 'online';
  updateConnectionLabel(status);
  $('#network-banner').hidden = status !== 'offline';
  if (status === 'offline') {
    $('#connection-message').textContent = `${reason}。正在自动重连。请确认电脑已启动服务、设备在同一局域网。换网后请重新扫码。`;
    state.info = { addresses: [], unavailable: true };
    renderConfig();
  }
  $('#choose-files-button').disabled = !state.online;
  renderDevices();
  updateComposer();
}

function applySnapshot(snapshot) {
  itemRevision++;
  state.clients = snapshot.clients || [];
  state.items.clear();
  for (const item of snapshot.items || []) state.items.set(item.id, item);
  for (const [id, task] of state.tasks) {
    const item = state.items.get(task.remoteId);
    if (!task.running && item && item.status !== 'uploading') state.tasks.delete(id);
  }
  if ($('#preview-dialog').open && !state.items.has($('#preview-dialog').dataset.id)) $('#preview-dialog').close();
  if ($('#receipts-dialog').open) renderReceiptList(state.items.get($('#receipts-dialog').dataset.id));
  if ($('#delete-dialog').open && !state.items.has($('#delete-dialog').dataset.id)) $('#delete-dialog').close();
  renderDevices();
  scheduleHistory();
}

function receiveItem(item) {
  if (!item) return;
  // HTTP responses and live updates can arrive in either order.
  const previous = state.items.get(item.id);
  if (previous?.status === 'ready' && (item.status !== 'ready' || previous.receipts.length > item.receipts.length)) return;
  if (previous?.status === 'cancelled' && item.status !== 'cancelled') return;
  if (previous?.status === 'uploading' && item.status === 'uploading' && previous.offset > item.offset) return;
  itemRevision++;
  state.items.set(item.id, item);
  const receipts = $('#receipts-dialog');
  if (receipts.open && receipts.dataset.id === item.id) renderReceiptList(item);
  // Local progress is rendered directly from the XHR without replacing the action buttons.
  if (previous && item.status === 'uploading' && item.senderId === state.client?.id) {
    for (const task of state.tasks.values()) {
      if (task.remoteId === item.id && task.status === 'uploading') return;
    }
  }
  if (item.type === 'file' && item.status !== 'uploading') {
    for (const [id, task] of state.tasks) {
      if (task.remoteId !== item.id) continue;
      task.status = item.status;
      if (!task.running) state.tasks.delete(id);
    }
  }
  scheduleHistory();
}

function scheduleReconnect() {
  if (state.reconnectTimer) return;
  const delay = Math.min(15000, 2000 * 2 ** Math.min(state.reconnectAttempt++, 3));
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    void joinSpace();
  }, delay);
}

let activeWatch = null;
let itemRevision = 0;

function stopWatching() {
  if (!activeWatch) return;
  clearTimeout(activeWatch.timer);
  activeWatch.source?.close();
  activeWatch = null;
}

function watchSpace() {
  const watch = { source: null, timer: null, lastAttempt: 0, lastEvent: Date.now() };
  activeWatch = watch;

  // Some mobile networks buffer event streams. Keep uploads usable with the
  // authenticated snapshot endpoint and periodically try a live stream again.
  async function poll() {
    const before = itemRevision;
    try {
      const snapshot = await api('/api/snapshot', {}, 8000);
      if (activeWatch !== watch) return;
      if (itemRevision === before) applySnapshot(snapshot);
      watch.lastEvent = Date.now();
      if (typeof EventSource === 'function' && !document.hidden && Date.now() - watch.lastAttempt > 60_000) connect();
      else watch.timer = setTimeout(poll, 4000);
    } catch (error) {
      if (activeWatch !== watch) return;
      stopWatching();
      setConnection('offline', error.message);
      scheduleReconnect();
    }
  }

  function fallback() {
    if (activeWatch !== watch) return;
    clearTimeout(watch.timer);
    watch.source?.close();
    watch.source = null;
    state.polling = true;
    updateConnectionLabel('online');
    void poll();
  }

  function connect() {
    watch.lastAttempt = Date.now();
    let source;
    try { source = new EventSource(`/api/events?token=${encodeURIComponent(state.token)}`); }
    catch { fallback(); return; }
    watch.source = source;
    watch.timer = setTimeout(fallback, 6000);
    const current = () => activeWatch === watch && source === watch.source;
    function listen(type, receive) {
      source.addEventListener(type, (event) => {
        if (!current()) return;
        clearTimeout(watch.timer);
        watch.lastEvent = Date.now();
        watch.timer = setTimeout(fallback, 35_000);
        if (state.polling) {
          state.polling = false;
          updateConnectionLabel('online');
        }
        if (receive) {
          try { receive(JSON.parse(event.data)); }
          catch { fallback(); }
        }
      });
    }
    listen('heartbeat');
    listen('snapshot', applySnapshot);
    listen('presence', ({ clients }) => {
      state.clients = clients || [];
      renderDevices();
    });
    listen('transfer-created', ({ requestId, id }) => {
      const task = state.tasks.get(requestId);
      if (task) task.remoteId = id;
    });
    listen('item', ({ item }) => receiveItem(item));
    source.onerror = () => { if (current()) fallback(); };
  }

  connect();
}

async function joinSpace(room = state.room) {
  if (state.joining) return;
  state.joining = true;
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  stopWatching();
  state.polling = false;
  const switching = room !== state.room;
  const saved = savedSession(room);
  if (switching || (!state.client && !state.reconnectAttempt)) setConnection('connecting');
  $('#reconnect-button').disabled = true;
  if (!switching) void refreshInfo();
  try {
    const joined = await api('/api/join', {
      method: 'POST',
      body: {
        name: state.name, mobile: device.mobile, room, fromRoom: state.room,
        clientId: saved?.client.id, token: saved?.token,
      },
    }, 10_000);
    const previousId = state.client?.id;
    if (switching) enterRoom(room);
    state.client = joined.client;
    state.name = joined.client.name;
    state.token = joined.token;
    state.config = { ...state.config, ...joined.config };
    if (!switching && previousId && previousId !== state.client.id) {
      state.revision++;
      for (const task of state.tasks.values()) {
        if (task.cancelRequested || task.cancelPending) {
          state.tasks.delete(task.id);
          continue;
        }
        task.pauseRequested = true;
        task.xhr?.abort();
        task.status = 'failed';
        task.error = '原设备身份已失效，请取消此条目并重新选择文件发送';
        task.sessionExpired = true;
      }
    }
    saveSession();
    applySnapshot(joined.snapshot);
    renderIdentity();
    renderConfig();
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
    state.reconnectAttempt = 0;
    setConnection('online');
    watchSpace();
    if (switching) toast(room === 'lobby' ? '已切换到公共空间' : `已加入空间 ${room}`);
  } catch (error) {
    setConnection('offline', error.message);
    if (switching) toast(`切换失败，${error.message}`, true);
    scheduleReconnect();
  } finally {
    $('#reconnect-button').disabled = false;
    state.joining = false;
    scheduleHistory();
  }
}

function renderIdentity() {
  const lobby = state.room === 'lobby';
  const name = lobby ? '公共空间' : `空间 ${state.room}`;
  $('#space-name').textContent = name;
  $('#space-button').title = `切换共享空间（当前为${name}）`;
  $('#space-button').setAttribute('aria-label', $('#space-button').title);
  $('#drag-target').textContent = `发送至${name}内的所有设备`;
  $('#invite-dialog-title').textContent = `邀请设备加入${name}`;
  $('#room-input').value = lobby ? '' : state.room;
  document.title = `${name} · 邻传 NearDrop`;
}

function renderDevices() {
  const clients = state.online ? state.clients.slice() : [];
  clients.sort((a, b) => Number(b.id === state.client?.id) - Number(a.id === state.client?.id));
  $('#device-count').textContent = String(clients.length);
  $('.radar').hidden = !state.online;
  const list = $('#devices');
  if (!clients.length) {
    list._html = null;
    const message = state.online ? '等待设备加入' : '连接后即可查看在线设备';
    list.innerHTML = `<p class="device-loading">${message}</p>`;
    return;
  }
  const html = clients.map((client) => {
    const self = client.id === state.client?.id;
    const phone = self ? device.mobile : client.mobile ?? /手机|iPhone|iPad|Android|平板/i.test(client.name);
    const name = escapeHtml(client.name);
    const subtitle = self ? `${device.system} · ${device.browser}` : '在线 · 可接收';
    const edit = `<button class="icon-button" id="profile-button" aria-label="修改设备名称" title="修改设备名称" aria-haspopup="dialog">${icon('edit')}</button>`;
    return `<div class="device${self ? ' self' : ''}">
      <span class="device-avatar">${icon(phone ? 'phone' : 'laptop')}</span>
      <div class="device-info">
        <div class="device-name"><span title="${name}">${name}</span>${self ? '<span class="self-tag">本机</span>' : ''}</div>
        <div class="device-subtitle">${subtitle}</div>
      </div>
      ${self ? edit : ''}
    </div>`;
  }).join('');
  if (list._html !== html) {
    list.innerHTML = html;
    list._html = html;
  }
}

function shareUrl(base = state.inviteBase) {
  if (!base) return '';
  const url = new URL('/', base);
  if (state.room !== 'lobby') url.searchParams.set('room', state.room);
  return url.href;
}

function availableAddresses() {
  if (!state.info || state.info.unavailable) return [];
  const addresses = [...(state.info.addresses || [])];
  // A phone may reach a different adapter from the host's default route.
  if (!state.info.localAccess && addresses.includes(location.origin)) addresses.unshift(location.origin);
  return [...new Set(addresses)];
}

async function refreshInfo() {
  if (state.loadingInfo) return;
  state.loadingInfo = true;
  for (const button of $$('.refresh-addresses')) button.disabled = true;
  try {
    state.info = await api('/api/info', {}, 6500);
    const before = state.config.localAccess;
    state.config = { ...state.config, ...state.info };
    if (before !== state.config.localAccess) scheduleHistory();
    if (state.preferredAddress && !state.info.addresses?.includes(state.preferredAddress)) {
      state.preferredAddress = null;
      storage.set('neardrop-network', null);
    }
  } catch {
    state.info = { addresses: [], unavailable: true };
  } finally {
    state.loadingInfo = false;
    for (const button of $$('.refresh-addresses')) button.disabled = false;
    renderConfig();
  }
}

function durationLabel(hours) {
  return hours % 24 === 0 ? `${hours / 24} 天` : `${hours} 小时`;
}

function renderConfig() {
  $('#max-file-size').textContent = formatBytes(state.config.maxFileSize);
  const hours = state.config.retentionHours;
  const retention = hours ? `保留 ${durationLabel(hours)}` : '长期保存';
  for (const label of $$('.retention-label')) label.textContent = retention;
  $('#upload-retention').textContent = `未完成的上传最多保留 ${durationLabel(Math.min(hours || 168, 168))}。`;
  const addresses = availableAddresses();
  state.inviteBase = addresses.includes(state.preferredAddress) ? state.preferredAddress : addresses[0] || null;
  if (state.online) updateConnectionLabel('online');
  const networks = addresses.map((base) => {
    const info = state.info.interfaces?.find((item) => item.url === base);
    const kind = info?.kind || 'other';
    const name = info?.name || ({ wifi: 'Wi-Fi', ethernet: '以太网', virtual: '虚拟网卡' })[kind] || '局域网';
    const label = kind === 'virtual' && name !== '虚拟网卡' ? `虚拟网卡 · ${name}` : name;
    return { base, label, kind, url: shareUrl(base) };
  });
  const selected = networks.find((item) => item.base === state.inviteBase);
  const url = selected?.url || '';
  const signature = JSON.stringify(networks);
  for (const panel of $$('.invite-content')) {
    const frame = panel.querySelector('.qr-frame');
    if (frame.dataset.url !== url) {
      const canvas = frame.querySelector('canvas');
      let painted = false;
      try { painted = url && window.renderInviteQR?.(canvas, url); } catch { /* Leave the link accessible. */ }
      frame.hidden = !painted;
      frame.dataset.url = url;
      canvas.setAttribute('aria-label', url ? `扫码打开 ${url}` : '当前空间的邀请二维码');
    }
    const fallback = panel.querySelector('.invite-fallback');
    fallback.hidden = !frame.hidden;
    panel.querySelector('.invite-hint').textContent = selected?.kind === 'virtual'
      ? '虚拟网卡可能无法连接，请优先选择 Wi-Fi 或以太网' : '连接同一局域网，扫码加入当前空间';
    if (frame.hidden) {
      let title = '仅本机可访问';
      let help = '请连接 Wi-Fi 或网线，或检查服务监听地址。';
      if (url) {
        title = '请使用邀请链接';
        help = '在同一局域网的设备上打开下方链接。';
      } else if (!state.info) {
        title = '正在获取局域网地址…';
        help = '';
      } else if (state.info.unavailable) {
        title = '暂时无法获取邀请地址';
        help = '请确认电脑已启动服务，点击上方刷新按钮重试。';
      }
      fallback.querySelector('strong').textContent = title;
      fallback.querySelector('p').textContent = help;
    }
    panel.querySelector('.address-row').hidden = !url;
    panel.querySelector('.interface-name').textContent = selected?.label || '';
    const displayed = panel.querySelector('.share-address');
    displayed.textContent = url ? new URL(url).host : '';
    if (url && state.room !== 'lobby') {
      const path = document.createElement('span');
      path.textContent = `/?room=${state.room}`;
      displayed.append(path);
    }
    displayed.title = url;
    const select = panel.querySelector('select');
    select.hidden = addresses.length < 2;
    panel.querySelector('.chevron').toggleAttribute('hidden', select.hidden);
    panel.querySelector('.address-row').classList.toggle('selectable', !select.hidden);
    if (select.dataset.options !== signature) {
      select.options.length = 0;
      for (const item of networks) select.add(new Option(`${item.label} · ${item.url}`, item.base));
      select.dataset.options = signature;
    }
    select.value = state.inviteBase || '';
    select.title = `选择局域网地址，当前为 ${url}`;
    const copyButton = panel.querySelector('.invite-copy');
    copyButton.disabled = !url;
    copyButton.hidden = !url;
  }
  $('#expand-qr').hidden = $('#sidebar-invite .qr-frame').hidden;
  const links = $('#lan-addresses');
  if (links.dataset.options !== signature) {
    links.dataset.options = signature;
    links.innerHTML = networks.map(({ url, label }) => {
      const link = escapeHtml(url);
      return `<div class="lan-address"><a href="${link}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}<br>${link}</a>
        <button data-copy-address="${link}" aria-label="复制地址 ${link}">复制</button></div>`;
    }).join('') || '<p>尚无可用的局域网地址，请检查网络连接和监听地址。</p>';
  }
}

function initInvites() {
  for (const panel of $$('.invite-content')) {
    panel.append($('#invite-template').content.cloneNode(true));
    panel.querySelector('select').addEventListener('change', (event) => {
      state.preferredAddress = event.target.value;
      storage.set('neardrop-network', state.preferredAddress);
      renderConfig();
    });
    panel.querySelector('.invite-copy').addEventListener('click', () => {
      if (state.inviteBase) void copyText(shareUrl(), '邀请链接已复制');
    });
    panel.querySelector('.refresh-addresses').addEventListener('click', refreshInfo);
  }
  $('#sidebar-invite .invite-copy').id = 'copy-link-button';
  $('#sidebar-invite .share-address').id = 'share-address';
  function showInvite() {
    $('#invite-dialog').showModal();
    void refreshInfo();
  }
  $('#sidebar-invite .qr-frame').addEventListener('click', showInvite);
  $('#expand-qr').addEventListener('click', showInvite);
  $('#mobile-invite').addEventListener('click', showInvite);
}

async function copyText(value, success) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      toast(success);
      return;
    }
  } catch { /* LAN HTTP and browser permissions can require a selection-based copy. */ }
  const input = document.createElement('textarea');
  input.value = value;
  input.readOnly = true;
  input.className = 'sr-only';
  const parent = $('dialog[open]') || document.body;
  const focused = document.activeElement;
  parent.append(input);
  input.select();
  let copied = false;
  try { copied = document.execCommand('copy'); } catch { /* Leave the content available for manual copying. */ }
  input.remove();
  focused?.focus({ preventScroll: true });
  if (copied) {
    toast(success);
  } else {
    const manual = $('#manual-copy');
    manual.value = value;
    $('#copy-dialog').showModal();
    manual.select();
  }
}

function switchTab(tab, focus = false) {
  state.tab = tab;
  for (const type of ['file', 'text']) {
    const active = type === tab;
    $(`#${type}-tab`).classList.toggle('active', active);
    $(`#${type}-tab`).setAttribute('aria-selected', String(active));
    $(`#${type}-tab`).tabIndex = active ? 0 : -1;
    $(`#${type}-panel`).hidden = !active;
  }
  if (focus) $(`#${tab}-tab`).focus();
  if (tab === 'text' && !focus) $('#message-input').focus();
}
function scheduleHistory() {
  if (state.renderFrame) return;
  state.renderFrame = requestAnimationFrame(() => { state.renderFrame = null; renderHistory(); });
}
function receiptsHtml(item) {
  if (item.status !== 'ready') return '';
  const mine = item.senderId === state.client?.id;
  const receipts = item.receipts || [];
  if (!mine) {
    const received = receipts.some((receipt) => receipt.clientId === state.client?.id);
    return received ? `<span class="receipt received">${icon('double-check')}已确认收到</span>` : '';
  }
  if (!receipts.length) return `<span class="receipt">${icon('clock')}等待确认</span>`;
  const label = receipts.length > 1 ? `${receipts.length} 台设备` : receipts[0].name;
  return `<button class="receipt received" data-action="receipts" data-id="${item.id}" aria-haspopup="dialog" title="查看接收确认">
    ${icon('double-check')}<span>${escapeHtml(label)}</span> 已确认收到${icon('chevron')}</button>`;
}

function renderReceiptList(item) {
  const dialog = $('#receipts-dialog');
  if (!item) return dialog.close();
  dialog.dataset.id = item.id;
  $('#receipt-list').innerHTML = item.receipts.map((receipt) => `
    <li>${icon('double-check')}<span>${escapeHtml(receipt.name)}</span>
      <time datetime="${escapeHtml(receipt.at)}">${formatTime(receipt.at)}</time>
    </li>`).join('');
}

function confirmationButton(item) {
  if (item.senderId === state.client?.id || item.receipts?.some((r) => r.clientId === state.client?.id)) return '';
  return `<button class="action-button accent" data-action="confirm" data-id="${item.id}">${icon('check')}确认收到</button>`;
}

function fileUrl(item, inline = false) {
  return `/api/files/${encodeURIComponent(item.id)}?token=${encodeURIComponent(state.token)}${inline ? '&inline=1' : ''}`;
}

function itemMeta(item) {
  const mine = item.senderId === state.client?.id;
  const sender = mine ? '我发送的' : `来自 ${escapeHtml(item.senderName)}`;
  return `<div class="item-meta">
    <span class="item-sender" title="${escapeHtml(item.senderName)}">${sender}</span>
    <span>·</span><time datetime="${escapeHtml(item.createdAt)}">${formatTime(item.createdAt)}</time>
    ${receiptsHtml(item)}
  </div>`;
}

function fileRow(file, details, actions) {
  const isImage = /^image\/(png|jpeg|gif|webp|avif)$/.test(file.mime || file.type);
  const previewable = isImage && file.status === 'ready';
  const name = escapeHtml(file.name);
  const thumbnail = previewable
    ? `<button class="thumbnail" data-action="preview" data-id="${file.id}" title="放大预览" aria-label="预览 ${name}">
        <img src="${fileUrl(file, true)}" alt="" loading="lazy" decoding="async">${icon('expand')}</button>`
    : `<span class="file-icon${isImage ? ' image-icon' : ''}">${icon(isImage ? 'image' : 'file')}</span>`;
  return `<div class="file-body">
    ${thumbnail}
    <div class="file-info">
      <div class="file-name" title="${name}">${name}</div>
      <div class="file-details"><span>${formatBytes(file.size)}</span>${details}</div>
    </div>
    ${actions ? `<div class="item-actions">${actions}</div>` : ''}
  </div>`;
}

function progressHtml(percent, label, failed = false) {
  return `<progress class="progress-track" data-progress-bar max="100" value="${percent}" aria-label="上传进度">${percent}%</progress>
    <div class="progress-row${failed ? ' error' : ''}">
      <span data-progress-label>${escapeHtml(label)}</span><strong data-progress-percent>${percent}%</strong>
    </div>`;
}

function itemCardHtml(item) {
  const meta = itemMeta(item);
  const confirm = confirmationButton(item);
  const mine = item.senderId === state.client?.id;
  const remove = mine || state.config.localAccess
    ? `<button class="action-button danger delete-item" data-action="delete" data-id="${item.id}" title="删除记录" aria-label="删除记录" aria-haspopup="dialog">${icon('trash')}</button>` : '';
  if (item.type === 'text') {
    return `${meta}<div class="text-content" dir="auto">${escapeHtml(item.text)}</div>
      <div class="item-actions text-actions">
        <button class="action-button" data-action="copy-message" data-id="${item.id}">${icon('copy')}复制文字</button>${confirm}${remove}
      </div>`;
  }
  if (item.status === 'ready') {
    const download = `<a class="action-button" href="${fileUrl(item)}" download="${escapeHtml(item.name)}" data-action="download" data-id="${item.id}">${icon('download')}下载文件</a>`;
    return meta + fileRow(item, '<span>可下载</span>', download + confirm + remove);
  }
  if (item.status === 'cancelled') return meta + fileRow(item, '<span>已取消</span>', remove);
  const cancel = `<button class="action-button danger" data-action="cancel-remote" data-id="${item.id}">${icon('close')}取消上传</button>`;
  const percent = item.size ? Math.min(99, Math.floor((item.offset || 0) / item.size * 100)) : 0;
  const label = mine ? '上传未完成，请回到原页面继续或取消后重新发送' : '发送方正在上传';
  return meta + fileRow(item, '<span>正在上传</span>', mine ? cancel : '') + progressHtml(percent, label);
}

function speedLabel(task) {
  const seconds = Math.max(1, (Date.now() - task.startedAt) / 1000);
  const speed = Math.max(0, task.progress - task.startOffset) / seconds;
  return `正在上传 · ${formatBytes(speed)}/s`;
}

function taskCardHtml(task) {
  const remote = state.items.get(task.remoteId);
  if (remote && remote.status !== 'uploading') return itemCardHtml(remote);
  const percent = task.file.size ? Math.min(99, Math.floor(task.progress / task.file.size * 100)) : 0;
  const meta = itemMeta({ createdAt: task.createdAt, senderName: state.name, senderId: state.client?.id });
  const labels = {
    queued: '等待上传', preparing: '正在准备传输…', paused: '已暂停，可从断点继续上传',
    failed: task.error, finishing: '正在完成传输…', cancelling: '正在取消…',
  };
  const label = labels[task.status] || task.retryLabel || speedLabel(task);
  const paused = task.status === 'paused';
  const failed = task.status === 'failed';
  let actions = '';
  if (!['finishing', 'cancelling'].includes(task.status)) {
    if (paused || failed) {
      if (!task.sessionExpired) {
        const retry = task.cancelPending ? '重试取消' : '重试';
        actions = `<button class="action-button accent" data-action="resume" data-id="${task.id}">
          ${icon(paused ? 'play' : 'retry')}${paused ? '继续' : retry}</button>`;
      }
    } else {
      actions = `<button class="action-button" data-action="pause" data-id="${task.id}" aria-label="暂停上传">${icon('pause')}暂停</button>`;
    }
    if (!task.cancelPending) {
      actions += `<button class="action-button danger" data-action="cancel" data-id="${task.id}" aria-label="取消上传" title="取消上传">${icon('close')}</button>`;
    }
  }
  const bytes = `<span data-progress-bytes>${formatBytes(task.progress)} 已上传</span>`;
  return meta + fileRow(task.file, bytes, actions) + progressHtml(percent, label, failed);
}

function renderHistory() {
  const localIds = new Set([...state.tasks.values()].map((task) => task.remoteId).filter(Boolean));
  const entries = [];
  for (const item of state.items.values()) {
    if (!localIds.has(item.id)) entries.push({ key: item.id, type: item.type, createdAt: item.createdAt, item });
  }
  for (const task of state.tasks.values()) {
    entries.push({ key: task.id, type: 'file', createdAt: task.createdAt, task });
  }
  const query = $('#search-input').value.trim().toLowerCase();
  const filtered = entries.filter(({ type, item, task }) => {
    if (state.filter !== 'all' && type !== state.filter) return false;
    if (!query) return true;
    const name = task ? state.name : item.senderName;
    const content = task ? task.file.name : item.name || item.text;
    return name.toLowerCase().includes(query) || content.toLowerCase().includes(query);
  });
  // Server timestamps are UTC ISO strings. Keep active tasks within reach even
  // when newer records fill the first page during a long-running upload.
  filtered.sort((a, b) => Number(Boolean(b.task)) - Number(Boolean(a.task))
    || (a.createdAt === b.createdAt ? 0 : a.createdAt > b.createdAt ? -1 : 1));
  $('#history-count').textContent = String(filtered.length);
  const limit = Math.max(state.tasks.size, state.historyLimit);
  const more = $('#more-history');
  more.hidden = filtered.length <= limit;
  if (!more.hidden) more.textContent = `加载更多（还有 ${filtered.length - limit} 条）`;
  filtered.length = Math.min(limit, filtered.length);
  const container = $('#activity-list');
  if (!filtered.length) {
    let label = '暂无传输记录';
    if (query) label = '没有找到匹配的记录';
    else if (state.filter === 'file') label = '暂无文件记录';
    else if (state.filter === 'text') label = '暂无文字消息';
    const hint = query || entries.length ? '试试其他关键词或筛选条件' : '发送和接收的内容会显示在这里';
    const html = `<div class="empty-state">${icon(query ? 'search' : 'inbox')}<h3>${label}</h3><p>${hint}</p></div>`;
    if (container.dataset.empty !== html) {
      container.innerHTML = html;
      container.dataset.empty = html;
    }
    return;
  }
  delete container.dataset.empty;
  container.querySelector('.empty-state')?.remove();
  const existing = new Map([...container.children].map((child) => [child.dataset.key, child]));
  const keys = new Set(filtered.map((entry) => entry.key));
  for (const [key, element] of existing) if (!keys.has(key)) element.remove();
  for (let index = 0; index < filtered.length; index++) {
    const entry = filtered[index];
    let element = existing.get(entry.key);
    if (!element) {
      element = document.createElement('article');
      element.dataset.key = entry.key;
    }
    element.className = `item-card ${entry.task?.status || ''}`;
    const html = entry.task ? taskCardHtml(entry.task) : itemCardHtml(entry.item);
    if (element._html !== html) {
      element.innerHTML = html;
      element._html = html;
    }
    if (container.children[index] !== element) container.insertBefore(element, container.children[index] || null);
  }
}

function updateTaskProgress(task, value) {
  task.progress = Math.max(0, Math.min(task.file.size, value));
  const element = $(`#activity-list [data-key="${task.id}"]`);
  if (!element?.querySelector('[data-progress-bar]')) return;
  const percent = task.file.size ? Math.min(99, Math.floor(task.progress / task.file.size * 100)) : 0;
  element.querySelector('[data-progress-bar]').value = percent;
  element.querySelector('[data-progress-percent]').textContent = `${percent}%`;
  element.querySelector('[data-progress-bytes]').textContent = `${formatBytes(task.progress)} 已上传`;
  if (task.status === 'uploading' && !task.retryLabel) {
    element.querySelector('[data-progress-label]').textContent = speedLabel(task);
  }
}

function uploadChunk(task, offset, blob) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    task.xhr = xhr;
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && !task.pauseRequested && !task.cancelRequested) {
        updateTaskProgress(task, offset + event.loaded);
      }
    };
    xhr.open('PUT', `/api/transfers/${encodeURIComponent(task.remoteId)}?offset=${offset}`);
    xhr.setRequestHeader('Authorization', `Bearer ${state.token}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.timeout = 120000;
    xhr.responseType = 'json';
    xhr.onload = () => {
      const data = xhr.response || {};
      if (xhr.status >= 200 && xhr.status < 300 && Number.isSafeInteger(data.offset)) {
        resolve(data);
      } else {
        const error = new Error(data.error || `上传失败（${xhr.status}）`);
        if (xhr.status >= 400) error.status = xhr.status;
        reject(error);
      }
    };
    xhr.onerror = () => reject(new Error('网络中断，请检查网络后重试'));
    xhr.ontimeout = () => reject(new Error('上传超时，请检查网络后重试'));
    xhr.onabort = () => reject(new Error('已中止上传'));
    xhr.send(blob);
  });
}

async function transferFile(task) {
  // A retry always starts at the last offset committed by the server.
  const { file } = task;
  const { item } = task.remoteId
    ? await api(`/api/transfers/${task.remoteId}`)
    : await api('/api/transfers', {
        method: 'POST',
        body: { name: file.name, size: file.size, mime: file.type || 'application/octet-stream', requestId: task.id },
      });
  if (task.sessionExpired) return;
  task.remoteId = item.id;
  receiveItem(item);
  if (item.status !== 'uploading' || task.cancelRequested || task.pauseRequested) return;
  task.startOffset = item.offset;
  task.progress = item.offset;
  task.startedAt = Date.now();
  task.status = 'uploading';
  task.retryLabel = '';
  scheduleHistory();
  let offset = item.offset;
  while (offset < file.size && !task.pauseRequested && !task.cancelRequested) {
    const end = Math.min(offset + state.config.chunkSize, file.size);
    const result = await uploadChunk(task, offset, file.slice(offset, end));
    if (task.sessionExpired || task.status === 'cancelled') return;
    offset = result.offset;
    task.attempts = 0;
    updateTaskProgress(task, offset);
    receiveItem(result.item);
  }
  if (task.cancelRequested || task.pauseRequested) return;
  task.status = 'finishing';
  scheduleHistory();
  const result = await api(`/api/transfers/${task.remoteId}/complete`, { method: 'POST', body: {} });
  if (!task.sessionExpired) receiveItem(result.item);
}

async function runTask(task) {
  task.running = true;
  state.running++;
  task.status = 'preparing';
  task.error = '';
  task.retryLabel = '';
  task.attempts = 0;
  scheduleHistory();
  try {
    while (!task.cancelRequested && !task.pauseRequested) {
      try {
        await transferFile(task);
        break;
      } catch (error) {
        if (task.cancelRequested || task.pauseRequested || ['ready', 'cancelled'].includes(task.status)) break;
        const retryable = !error.status || [408, 409, 429, 500, 502, 503, 504].includes(error.status);
        if (retryable && task.attempts < 2) {
          task.attempts++;
          task.status = 'retrying';
          task.retryLabel = `传输中断，正在重试（${task.attempts}/2）…`;
          scheduleHistory();
          await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** (task.attempts - 1)));
          continue;
        }
        task.status = 'failed';
        if ([401, 404].includes(error.status)) {
          task.sessionExpired = true;
          task.error = '内容已过期或原设备身份已失效，请取消此条目并重新选择文件发送';
        } else {
          task.error = `${error.message}。可点击“重试”继续`;
        }
        break;
      }
    }
  } finally {
    if (['ready', 'cancelled'].includes(task.status)) state.tasks.delete(task.id);
    else if (task.cancelRequested) await finishCancellation(task);
    else if (task.pauseRequested && !task.sessionExpired) task.status = 'paused';
    task.running = false;
    task.xhr = null;
    state.running--;
    scheduleHistory();
    runQueue();
  }
}

function runQueue() {
  for (const task of state.tasks.values()) {
    if (state.running >= state.maxConcurrent) break;
    if (task.status === 'queued' && !task.running) void runTask(task);
  }
}

function queueFiles(fileList) {
  if (!state.client || !state.online) {
    toast('请等待连接恢复后再选择文件', true);
    return;
  }
  const files = [...fileList];
  if (state.tasks.size + files.length > 50) {
    toast('最多同时保留 50 个待传文件，请分批发送', true);
    return;
  }
  let added = 0;
  for (const file of files) {
    if (file.size > state.config.maxFileSize) {
      toast(`${file.name} 超过单文件 ${formatBytes(state.config.maxFileSize)} 限制`, true);
      continue;
    }
    const id = uniqueId();
    state.tasks.set(id, { id, file, createdAt: new Date().toISOString(), progress: 0, status: 'queued' });
    added++;
  }
  if (!added) return;
  switchTab('file');
  resetHistory();
  runQueue();
  toast(`已添加 ${added} 个文件，开始上传`);
}

async function deleteTransfer(id) {
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await api(`/api/transfers/${id}`, { method: 'DELETE' });
      return result.item;
    } catch (error) {
      if (error.code === 'TRANSFER_CLOSED' && error.item?.status === 'ready') return error.item;
      if (error.code !== 'UPLOAD_BUSY' || attempt >= 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200 * 2 ** attempt));
    }
  }
}

async function finishCancellation(task) {
  try {
    if (task.remoteId && !task.sessionExpired) {
      const item = await deleteTransfer(task.remoteId);
      if (state.tasks.get(task.id) !== task) return;
      receiveItem(item);
      if (item.status === 'ready') toast('文件已上传完成');
    }
  } catch (error) {
    if (state.tasks.get(task.id) !== task) return;
    const remote = state.items.get(task.remoteId);
    if (remote?.status === 'ready' || remote?.status === 'cancelled') {
      state.tasks.delete(task.id);
      scheduleHistory();
      return;
    }
    if (![401, 404].includes(error.status)) {
      task.cancelPending = true;
      task.status = 'failed';
      task.error = '取消请求未送达，请重试取消';
      scheduleHistory();
      return;
    }
    state.items.delete(task.remoteId);
  }
  state.tasks.delete(task.id);
  scheduleHistory();
}

function cancelTask(task) {
  if (['finishing', 'ready', 'cancelled', 'cancelling'].includes(task.status)) return;
  task.cancelRequested = true;
  task.pauseRequested = false;
  task.status = 'cancelling';
  scheduleHistory();
  if (task.running) task.xhr?.abort();
  else void finishCancellation(task);
}

function showImage(item) {
  const dialog = $('#preview-dialog');
  dialog.dataset.id = item.id;
  $('#preview-title').textContent = item.name;
  $('#preview-title').title = item.name;
  $('#preview-download').href = fileUrl(item);
  $('#preview-download').download = item.name;
  $('#preview-error').hidden = true;
  const image = $('#preview-image');
  image.hidden = false;
  image.alt = item.name;
  image.src = fileUrl(item, true);
  dialog.showModal();
}

function askToDelete(item) {
  if (state.deletingId || item.status === 'uploading') return;
  const dialog = $('#delete-dialog');
  dialog.dataset.id = item.id;
  $('#delete-content').textContent = item.type === 'file' ? item.name : item.text;
  $('#delete-note').textContent = item.type === 'file' && item.status === 'ready'
    ? '文件和记录将从服务电脑永久删除，空间里的所有设备都将无法再下载。'
    : '记录将从服务电脑和空间中永久删除，所有设备都会失去这条记录。';
  dialog.showModal();
}

async function confirmDeletion() {
  const dialog = $('#delete-dialog');
  const id = dialog.dataset.id;
  if (!dialog.open || state.deletingId || !state.items.has(id)) return;
  const revision = state.revision;
  state.deletingId = id;
  $('#delete-confirm').disabled = true;
  $('#delete-cancel').disabled = true;
  try {
    await api(`/api/items/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (revision !== state.revision) return;
    itemRevision++;
    state.items.delete(id);
    scheduleHistory();
    dialog.close();
    toast('已删除传输记录');
  } catch (error) {
    if (revision === state.revision) toast(error.message, true);
  } finally {
    state.deletingId = null;
    $('#delete-confirm').disabled = false;
    $('#delete-cancel').disabled = false;
  }
}

async function handleActivityAction(event) {
  const button = event.target.closest('[data-action]');
  if (!button) return;
  const { action, id } = button.dataset;
  const task = state.tasks.get(id);
  const item = state.items.get(id);
  if (action === 'pause' && task && !['finishing', 'ready', 'cancelled', 'cancelling'].includes(task.status)) {
    task.pauseRequested = true;
    task.xhr?.abort();
    if (!task.running) task.status = 'paused';
    scheduleHistory();
    return;
  }
  if (action === 'resume' && task && !task.running) {
    if (task.cancelPending) return cancelTask(task);
    task.status = 'queued';
    task.pauseRequested = false;
    task.cancelRequested = false;
    scheduleHistory();
    runQueue();
    return;
  }
  if (action === 'cancel' && task) return cancelTask(task);
  if (!item) return;
  if (action === 'delete') return askToDelete(item);
  if (action === 'receipts') {
    renderReceiptList(item);
    $('#receipts-dialog').showModal();
    return;
  }
  if (action === 'preview') return showImage(item);
  if (action === 'copy-message') return copyText(item.text, '文字已复制');
  if (action === 'download') {
    const mine = item.senderId === state.client?.id;
    toast(mine ? '请在浏览器中查看下载进度' : '请在浏览器中查看下载进度，保存后可确认收到');
    return;
  }
  if (action !== 'confirm' && action !== 'cancel-remote') return;
  button.disabled = true;
  const revision = state.revision;
  try {
    const result = action === 'confirm'
      ? (await api(`/api/items/${id}/receipt`, { method: 'POST', body: {} })).item
      : await deleteTransfer(id);
    if (state.revision !== revision) return;
    receiveItem(result);
    if (action === 'confirm') toast('已向发送方确认收到');
    else toast(result.status === 'ready' ? '文件已上传完成' : '已取消上传');
  } catch (error) {
    if (state.revision === revision) toast(error.message, true);
    button.disabled = false;
  }
}

function updateComposer() {
  const text = $('#message-input').value;
  $('#character-count').textContent = String(text.length);
  $('#draft-mark').hidden = !text.trim();
  $('#send-message-button').disabled = state.sendingMessage || !text.trim() || !state.online;
}

async function sendMessage(event) {
  event.preventDefault();
  const input = $('#message-input');
  const text = input.value.trim();
  if (!text || state.sendingMessage) return;
  if (!state.online) {
    toast('请等待连接恢复后再发送', true);
    return;
  }
  state.sendingMessage = true;
  const revision = state.revision;
  const button = $('#send-message-button');
  button.disabled = true;
  button.innerHTML = `${icon('send')}发送中…`;
  if (state.pendingMessage?.text !== text) state.pendingMessage = { text, requestId: uniqueId() };
  saveDraft();
  try {
    const result = await api('/api/messages', { method: 'POST', body: state.pendingMessage });
    if (revision !== state.revision) return;
    receiveItem(result.item);
    if (input.value.trim() === text) {
      input.value = '';
      saveDraft();
    }
    state.pendingMessage = null;
    resetHistory();
    toast('文字已发送到当前空间');
  } catch (error) {
    toast(`${error.message}，内容已保留，可再次发送`, true);
  } finally {
    state.sendingMessage = false;
    button.innerHTML = `${icon('send')}发送文字`;
    updateComposer();
  }
}

function setFilter(filter) {
  state.filter = filter;
  state.historyLimit = historyPageSize;
  for (const button of $$('.filters button')) {
    const active = button.dataset.filter === filter;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  }
  scheduleHistory();
}

function setSearch(open, focus = true) {
  state.historyLimit = historyPageSize;
  $('#search-box').hidden = !open;
  $('#search-button').setAttribute('aria-expanded', String(open));
  if (!open) $('#search-input').value = '';
  if (focus) $(open ? '#search-input' : '#search-button').focus();
  scheduleHistory();
}

function resetHistory() {
  setFilter('all');
  setSearch(false, false);
}

function enterRoom(room) {
  state.room = room;
  restoreDraft();
  state.revision++;
  state.tasks.clear();
  state.items.clear();
  state.clients = [];
  resetHistory();
  const url = new URL(location.href);
  url.search = '';
  if (room !== 'lobby') url.searchParams.set('room', room);
  history.replaceState(null, '', url);
  $('#space-dialog').close();
}

function changeSpace(room) {
  if (room === state.room) return $('#space-dialog').close();
  if (state.tasks.size) {
    toast('请先完成或取消文件传输，再切换空间', true);
    return;
  }
  if (state.sendingMessage || state.joining) {
    toast('正在连接或发送，请稍候再切换', true);
    return;
  }
  void joinSpace(room);
}

function openProfile() {
  $('#name-input').value = state.name;
  $('#profile-dialog').showModal();
  $('#name-input').select();
}

async function saveProfile(event) {
  event.preventDefault();
  const input = $('#name-input');
  const name = input.value.trim();
  if (!name) {
    input.focus();
    toast('请输入设备名称', true);
    return;
  }
  const revision = state.revision;
  const submit = event.currentTarget.querySelector('button');
  submit.disabled = true;
  try {
    const result = await api('/api/profile', { method: 'PATCH', body: { name } });
    if (revision !== state.revision) return;
    state.client = result.client;
    state.name = result.client.name;
    saveSession();
    state.clients = state.clients.map((client) => client.id === state.client.id ? state.client : client);
    renderDevices();
    $('#profile-dialog').close();
    toast('设备名称已更新');
  } catch (error) {
    if (revision === state.revision) toast(error.message, true);
  } finally {
    submit.disabled = false;
  }
}

if (['macOS', 'iPad', 'iPhone'].includes(device.system)) {
  $('#modifier-key').textContent = '⌘';
  $('#send-modifier').textContent = '⌘';
}

$('#file-tab').addEventListener('click', () => switchTab('file'));
$('#text-tab').addEventListener('click', () => switchTab('text'));
$('.tabs').addEventListener('keydown', (event) => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  let next = state.tab === 'file' ? 'text' : 'file';
  if (event.key === 'Home') next = 'file';
  if (event.key === 'End') next = 'text';
  switchTab(next, true);
});
$('#dropzone').addEventListener('click', () => {
  if (state.online) $('#file-input').click();
  else toast('请等待连接恢复后再选择文件', true);
});
$('#file-input').addEventListener('change', (event) => {
  queueFiles(event.target.files);
  event.target.value = '';
});
$('#message-form').addEventListener('submit', sendMessage);
$('#message-input').addEventListener('input', saveDraft);
$('#message-input').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) void sendMessage(event);
});
$('#activity-list').addEventListener('click', handleActivityAction);
$('#delete-confirm').addEventListener('click', confirmDeletion);
$('#delete-dialog').addEventListener('cancel', (event) => {
  if (state.deletingId) event.preventDefault();
});
$('#more-history').addEventListener('click', () => {
  state.historyLimit += historyPageSize;
  scheduleHistory();
});
$$('.filters button').forEach((button) => button.addEventListener('click', () => setFilter(button.dataset.filter)));
$('#search-button').addEventListener('click', () => setSearch($('#search-box').hidden));
$('#close-search').addEventListener('click', () => setSearch(false));
$('#search-input').addEventListener('input', () => {
  state.historyLimit = historyPageSize;
  scheduleHistory();
});
$('#search-input').addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !event.isComposing) {
    event.preventDefault();
    setSearch(false);
  }
});
$('#preview-image').addEventListener('error', () => {
  $('#preview-image').hidden = true;
  $('#preview-error').hidden = false;
});
$('#preview-dialog').addEventListener('close', () => {
  $('#preview-image').removeAttribute('src');
  $('#preview-download').removeAttribute('href');
});

initInvites();
$('#help-button').addEventListener('click', () => {
  $('#help-dialog').showModal();
  void refreshInfo();
});
$('#lan-addresses').addEventListener('click', (event) => {
  const button = event.target.closest('[data-copy-address]');
  if (button) void copyText(button.dataset.copyAddress, '地址已复制');
});
$('#space-button').addEventListener('click', () => {
  renderRecentRooms();
  $('#space-dialog').showModal();
  if (!device.mobile) $('#room-input').select();
});
$('#join-lobby-button').addEventListener('click', () => changeSpace('lobby'));
$('#recent-room-list').addEventListener('click', (event) => {
  const code = event.target.closest('[data-room]')?.dataset.room;
  if (code && roomCode.test(code)) changeSpace(code);
});
$('#space-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const value = $('#room-input').value.trim().toUpperCase();
  if (roomCode.test(value)) changeSpace(value);
});
$('#room-input').addEventListener('paste', (event) => {
  const text = event.clipboardData?.getData('text');
  if (!text) return;
  const code = text.replace(/[\s-]/g, '').toUpperCase();
  if (roomCode.test(code)) {
    event.preventDefault();
    event.target.value = code;
  } else if (text.length > 6) {
    event.preventDefault();
    toast('请粘贴六位空间码，可用空格或连字符分隔', true);
  }
});
$('#room-input').addEventListener('input', (event) => {
  event.target.value = event.target.value.replace(/[^a-z0-9]/gi, '').toUpperCase();
});
$('#create-room-button').addEventListener('click', () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  changeSpace([...bytes].map((value) => chars[value % chars.length]).join(''));
});
$('#devices-toggle').addEventListener('click', (event) => {
  const open = $('.devices-card').classList.toggle('open');
  event.currentTarget.setAttribute('aria-expanded', String(open));
  event.currentTarget.setAttribute('aria-label', open ? '收起在线设备' : '显示在线设备');
});
$('#devices').addEventListener('click', (event) => {
  if (event.target.closest('#profile-button')) openProfile();
});
$('#profile-form').addEventListener('submit', saveProfile);

// Support mobile browsers that implement fetch but predate native modal dialogs.
function enableDialogFallback(dialog) {
  const backdrop = document.createElement('div');
  backdrop.className = 'dialog-backdrop';
  backdrop.hidden = true;
  document.body.append(backdrop);
  backdrop.append(dialog);
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  let previousFocus;
  dialog.showModal = () => {
    previousFocus = document.activeElement;
    document.body.append(backdrop);
    backdrop.hidden = false;
    dialog.open = true;
    dialog.setAttribute('open', '');
    (dialog.querySelector('[autofocus]') || dialog.querySelector('button'))?.focus();
  };
  dialog.close = () => {
    if (!dialog.open) return;
    dialog.open = false;
    dialog.removeAttribute('open');
    backdrop.hidden = true;
    previousFocus?.focus();
    dialog.dispatchEvent(new Event('close'));
  };
  const cancel = () => {
    if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
  };
  backdrop.addEventListener('click', (event) => { if (event.target === backdrop) cancel(); });
  backdrop.addEventListener('keydown', (event) => { if (event.key === 'Escape' && !event.isComposing) cancel(); });
}

$$('.close-dialog').forEach((button) => button.addEventListener('click', () => button.closest('dialog').close()));
for (const dialog of $$('dialog')) {
  if (typeof dialog.showModal !== 'function') enableDialogFallback(dialog);
  dialog.addEventListener('click', (event) => {
    if (event.target !== dialog || (dialog.id === 'delete-dialog' && state.deletingId)) return;
    const { left, right, top, bottom } = dialog.getBoundingClientRect();
    if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) dialog.close();
  });
  dialog.addEventListener('close', () => {
    const region = dialog.querySelector('.toast-region');
    if (region) {
      region.textContent = '';
      document.body.append(region);
    }
  });
}

$('#reconnect-button').addEventListener('click', () => joinSpace());
function refreshConnection() {
  if (state.joining) return;
  if (!activeWatch || !state.online || Date.now() - activeWatch.lastEvent > 20_000) void joinSpace();
  else void refreshInfo();
}
window.addEventListener('offline', () => {
  stopWatching();
  setConnection('offline', '网络已断开');
  scheduleReconnect();
});
window.addEventListener('online', refreshConnection);
window.addEventListener('storage', (event) => {
  if (event.key === 'neardrop-name' && event.newValue) state.name = event.newValue;
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refreshConnection();
});
window.addEventListener('pageshow', (event) => {
  if (event.persisted) refreshConnection();
});
window.addEventListener('pagehide', () => {
  stopWatching();
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
});
setInterval(() => {
  if (!document.hidden && state.online) void refreshInfo();
}, 15_000);
window.addEventListener('beforeunload', (event) => {
  if (state.tasks.size) {
    event.preventDefault();
    event.returnValue = '';
  }
});
let dragDepth = 0;
function clearDrag() {
  dragDepth = 0;
  $('#drag-overlay').hidden = true;
}
document.addEventListener('dragenter', (event) => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  dragDepth++;
  if (!$('dialog[open]')) $('#drag-overlay').hidden = false;
});
document.addEventListener('dragover', (event) => {
  if (event.dataTransfer.types.includes('Files')) event.preventDefault();
});
document.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) clearDrag();
});
document.addEventListener('dragend', clearDrag);
window.addEventListener('blur', clearDrag);
document.addEventListener('drop', (event) => {
  event.preventDefault();
  clearDrag();
  if (!$('dialog[open]') && event.dataTransfer.files.length) queueFiles(event.dataTransfer.files);
});
document.addEventListener('paste', (event) => {
  if (!$('dialog[open]') && event.clipboardData?.files.length) {
    event.preventDefault();
    queueFiles(event.clipboardData.files);
  }
});

renderIdentity();
restoreDraft();
renderHistory();
void joinSpace();
