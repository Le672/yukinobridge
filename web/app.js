import { guard } from '/utils.js';
const $ = id => document.getElementById(id);
let token = '', currentView = 'overview', summary, streamAbort, refreshTimer, loggedIn = false;
let recent = [];
let pluginSignature = '';
const labels = { overview: '运行概览', events: '事件流', actions: '动作调试', plugins: '插件管理', audit: '调用审计', logs: '运行日志', deliveries: '失败投递' };
const number = n => Number(n ?? 0).toLocaleString('zh-CN');
const time = n => new Date(n).toLocaleTimeString('zh-CN', { hour12: false });
function element(tag, className, text) {
  const el = document.createElement(tag); if (className) el.className = className;
  if (text !== undefined) el.textContent = text; return el;
}
function notice(message, bad = false) { $('notice').textContent = message; $('notice').className = `notice${bad ? ' bad' : ''}`; }
async function api(path, data, signal) {
  const response = await fetch(path, { method: data === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, ...(data === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }), signal });
  if (response.status === 401) throw new Error('管理令牌无效或已更换');
  if (!response.ok) { const error = await response.json().catch(() => ({})); throw new Error(error.message ?? `HTTP ${response.status}`); }
  return response;
}
async function json(path, data) { return (await api(path, data)).json(); }
function run(task) { return guard(task, e => notice(e instanceof Error ? e.message : String(e), true)); }
function selectOptions(id, bots, all = false) {
  const select = $(id), old = select.value;
  const signature = JSON.stringify([all, bots.map(bot => [bot.id, bot.selfId])]);
  if (select.dataset.signature === signature) return;
  select.dataset.signature = signature;
  const options = all ? [new Option('全部账号', '')] : [];
  for (const bot of bots) options.push(new Option(`${bot.id} · ${bot.selfId}`, bot.id));
  select.replaceChildren(...options);
  if ([...select.options].some(o => o.value === old)) select.value = old;
}
function card(bot) {
  const el = element('article', 'bot-card'); const top = element('div', 'card-top');
  top.append(element('div', 'avatar', bot.id.slice(0, 2).toUpperCase()), element('span', `badge${bot.connected ? '' : ' off'}`, bot.connected ? '传输已连接' : '等待连接'));
  el.append(top, element('h3', '', bot.id), element('p', '', `QQ ${bot.selfId} · ${bot.kind === 'mock' ? '本地模拟 / 无真实 QQ' : bot.kind}`));
  const meta = element('div', 'card-meta'); meta.append(element('span', '', `队列 ${bot.queuedActions}`), element('span', '', `执行中 ${bot.runningActions}`), element('span', '', `待消费 ${bot.queuedEvents}`));
  el.append(meta); if (bot.lastError) el.append(element('p', 'error', bot.lastError)); return el;
}
function eventRow(item, detailed = false) {
  const event = item.event; const row = element(detailed ? 'details' : 'div', 'event-row');
  const head = element(detailed ? 'summary' : 'div', 'event-head');
  head.append(element('span', 'event-tag', String(event.post_type)), element('span', '', item.botId), element('span', 'event-id', `#${item.id}`), element('time', '', time(item.receivedAt)));
  const preview = event.raw_message ?? (event.message ? JSON.stringify(event.message) : [event.notice_type, event.request_type, event.meta_event_type].filter(Boolean).join(' · '));
  head.append(element('div', 'event-preview', preview || 'OneBot 事件')); row.append(head);
  if (detailed) row.append(element('pre', '', JSON.stringify(item, null, 2))); return row;
}
function empty(target, text = '暂时没有记录') { $(target).replaceChildren(element('p', 'empty', text)); }
function renderRecent() { recent.length ? $('recent-events').replaceChildren(...recent.slice(0, 8).map(v => eventRow(v))) : empty('recent-events', '连接后，收到的第一条事件会出现在这里'); }
function renderPlugins() {
  const signature = JSON.stringify(summary.plugins);
  if (pluginSignature === signature) return;
  pluginSignature = signature;
  $('plugin-list').replaceChildren(...summary.plugins.map(plugin => {
    const card = element('article', 'plugin-card');
    card.append(element('span', `badge${plugin.enabled ? '' : ' off'}`, plugin.enabled ? '已启用' : '已停用'), element('h3', '', plugin.name), element('p', '', `${plugin.id} · v${plugin.version}`), element('p', '', `命令：${plugin.commands.map(n => `/${n}`).join('  ') || '无'}`), element('p', '', `异常 ${plugin.errors} 次 · SDK 权限：${plugin.allowActions.join(', ') || '无'}`));
    if (plugin.lastError) card.append(element('p', 'error', plugin.lastError));
    const actions = element('div', 'plugin-actions');
    for (const [action, label] of [[plugin.enabled ? 'disable' : 'enable', plugin.enabled ? '停用插件' : '启用插件'], ...(plugin.reloadable ? [['reload', '重新加载']] : [])]) {
      const button = element('button', 'secondary', label);
      button.addEventListener('click', run(async () => {
        button.disabled = true;
        try { await json(`/admin/plugins/${encodeURIComponent(plugin.id)}/${action}`, {}); await refresh(); notice(`${plugin.name}：${label}成功`); }
        finally { button.disabled = false; }
      })); actions.append(button);
    }
    card.append(actions); return card;
  }));
}
async function refresh() {
  summary = await json('/admin/summary');
  $('stat-online').textContent = `${summary.bots.filter(b => b.connected).length} / ${summary.bots.length}`;
  $('stat-events').textContent = number(summary.stats.events); $('stat-actions').textContent = number(summary.stats.actions);
  $('stat-failures').textContent = `${number(summary.stats.failures)} 次失败`;
  const seconds = Math.floor(summary.uptimeMs / 1000); $('stat-uptime').textContent = seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m` : `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m`;
  $('stat-memory').textContent = `${summary.memoryMb} MB · ${summary.node}`;
  $('account-count').textContent = `${summary.bots.length} ACCOUNTS`;
  $('bots').replaceChildren(...summary.bots.map(card));
  selectOptions('action-bot', summary.bots); selectOptions('events-bot', summary.bots, true);
  const demos = summary.bots.filter(b => b.kind === 'mock'); selectOptions('demo-bot', demos);
  $('demo-form').querySelector('button').disabled = demos.length === 0;
  if (currentView === 'plugins') renderPlugins();
}
async function queryEvents(ascending = false) {
  const params = new URLSearchParams({ limit: '100', ...(ascending ? { order: 'asc', after: $('events-after').value || '0' } : {}) });
  if ($('events-bot').value) params.set('botId', $('events-bot').value);
  if ($('events-type').value) params.set('postType', $('events-type').value);
  const events = await json(`/admin/events?${params}`);
  events.length ? $('event-list').replaceChildren(...events.map(v => eventRow(v, true))) : empty('event-list');
}
async function audit() {
  const items = await json('/admin/audits');
  $('audit-list').replaceChildren(...items.map(item => {
    const tr = element('tr');
    for (const value of [time(item.time), item.bot_id, item.action, `${item.status} / ${item.retcode}`, `${item.duration_ms} ms`, item.source]) tr.append(element('td', '', value));
    return tr;
  }));
}
async function logs() { $('log-list').textContent = (await json('/admin/logs')).map(v => `${v.time}  ${v.level.toUpperCase()}  ${v.message}${v.details ? `  ${JSON.stringify(v.details)}` : ''}`).join('\n') || '暂无日志'; }
async function deliveries() {
  const items = await json('/admin/dead-letters');
  if (!items.length) { empty('delivery-list', '没有失败投递'); return; }
  $('delivery-list').replaceChildren(...items.map(item => {
    const row = element('div', 'delivery-item'); row.append(element('p', '', `#${item.id} · ${item.target_id} · ${item.bot_id} · 已尝试 ${item.attempts} 次`), element('p', 'error', item.last_error));
    const button = element('button', 'secondary', '重新投递 ↗'); button.addEventListener('click', run(async () => { await json(`/admin/dead-letters/${item.id}/retry`, {}); await deliveries(); notice('已重新加入投递队列'); })); row.append(button); return row;
  }));
}
async function showView(name) {
  if (!labels[name]) return;
  currentView = name;
  document.querySelectorAll('.view').forEach(el => el.classList.toggle('hidden', el.id !== `view-${name}`));
  document.querySelectorAll('.nav').forEach(el => el.classList.toggle('active', el.dataset.view === name));
  $('breadcrumb').textContent = labels[name];
  if (name === 'events') await queryEvents();
  if (name === 'plugins') { await refresh(); renderPlugins(); }
  if (name === 'audit') await audit();
  if (name === 'logs') await logs();
  if (name === 'deliveries') await deliveries();
}
async function connectStream() {
  streamAbort?.abort(); const controller = new AbortController(); streamAbort = controller;
  try {
    const response = await api('/admin/stream', undefined, controller.signal);
    $('connection-dot').classList.remove('off'); $('connection-text').textContent = '事件流已连接';
    const reader = response.body.getReader(), decoder = new TextDecoder(); let pending = '';
    for (;;) {
      const { value, done } = await reader.read(); if (done) break; pending += decoder.decode(value, { stream: true });
      if (pending.length > 4 * 1024 * 1024) throw new Error('事件流帧过大');
      let boundary;
      while ((boundary = pending.indexOf('\n\n')) !== -1) {
        const frame = pending.slice(0, boundary); pending = pending.slice(boundary + 2);
        const line = frame.split('\n').find(l => l.startsWith('data: ')); if (!line) continue;
        const entry = JSON.parse(line.slice(6)); recent.unshift(entry); recent = recent.slice(0, 100); renderRecent();
        if (currentView === 'events' && !$('events-bot').value && !$('events-type').value) {
          $('event-list').querySelector('.empty')?.remove(); $('event-list').prepend(eventRow(entry, true));
          while ($('event-list').children.length > 100) $('event-list').lastChild.remove();
        }
      }
    }
  } catch (error) { if (!controller.signal.aborted) notice(`实时事件流中断：${error.message}。可手动刷新；历史事件已持久化。`, true); }
  if (!controller.signal.aborted) { $('connection-dot').classList.add('off'); $('connection-text').textContent = '事件流已中断'; }
}
$('login-form').addEventListener('submit', async event => {
  event.preventDefault(); const button = $('login-form').querySelector('button'); button.disabled = true;
  token = $('token').value.trim(); $('login-error').textContent = '';
  try {
    await refresh(); recent = await json('/admin/events?limit=8'); renderRecent(); loggedIn = true;
    $('login').classList.add('hidden'); $('app').classList.remove('hidden'); $('token').value = '';
    void connectStream(); refreshTimer = setInterval(() => { if (loggedIn && !document.hidden) void refresh().catch(e => notice(e.message, true)); }, 5000);
  } catch (error) { $('login-error').textContent = error.message; token = ''; }
  finally { button.disabled = false; }
});
$('logout').addEventListener('click', () => { loggedIn = false; clearInterval(refreshTimer); streamAbort?.abort(); token = ''; $('app').classList.add('hidden'); $('login').classList.remove('hidden'); });
document.querySelectorAll('[data-view]').forEach(el => el.addEventListener('click', run(() => showView(el.dataset.view))));
document.querySelectorAll('[data-goto]').forEach(el => el.addEventListener('click', run(() => showView(el.dataset.goto))));
$('refresh').addEventListener('click', run(async () => { await refresh(); recent = await json('/admin/events?limit=8'); renderRecent(); if (streamAbort?.signal.aborted === false) streamAbort.abort(); void connectStream(); notice('状态已更新'); }));
$('events-refresh').addEventListener('click', run(() => queryEvents())); $('events-query').addEventListener('click', run(() => queryEvents(true)));
for (const id of ['events-bot', 'events-type']) $(id).addEventListener('change', run(() => queryEvents()));
$('audit-refresh').addEventListener('click', run(audit)); $('logs-refresh').addEventListener('click', run(logs)); $('deliveries-refresh').addEventListener('click', run(deliveries));
$('demo-form').addEventListener('submit', run(async event => {
  event.preventDefault(); await json('/admin/demo-message', { botId: $('demo-bot').value, text: $('demo-text').value }); await refresh(); notice('演示消息已进入事件管线');
}));
$('action-form').addEventListener('submit', run(async event => {
  event.preventDefault(); const button = $('action-form').querySelector('button'); button.disabled = true;
  try {
    const params = JSON.parse($('action-params').value);
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('参数必须为 JSON 对象');
    const started = performance.now();
    const result = await json('/admin/action', { botId: $('action-bot').value, request: { action: $('action-name').value.trim(), params, echo: 'console' } });
    $('action-result').textContent = JSON.stringify(result, null, 2); $('action-time').textContent = `${Math.round(performance.now() - started)} ms`;
    await refresh();
  } finally { button.disabled = false; }
}));
