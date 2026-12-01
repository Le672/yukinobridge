import { guard } from '/utils.js';
const $ = id => document.getElementById(id);
let token = '', currentView = 'overview', summary, streamAbort, refreshTimer, loggedIn = false;
let recent = [];
let pluginSignature = '';
let noticeTimer;
const labels = { overview: '概览', accounts: 'QQ 登录', events: '事件', actions: '动作', plugins: '插件', audit: '审计', logs: '日志', deliveries: '失败投递' };
const number = n => Number(n ?? 0).toLocaleString('zh-CN');
const time = n => new Date(n).toLocaleTimeString('zh-CN', { hour12: false });
function element(tag, className, text) {
  const el = document.createElement(tag); if (className) el.className = className;
  if (text !== undefined) el.textContent = text; return el;
}
function notice(message, bad = false) {
  clearTimeout(noticeTimer);
  const target = $('notice'), dismiss = element('button', 'notice-dismiss', '×');
  dismiss.type = 'button'; dismiss.setAttribute('aria-label', '关闭提示');
  dismiss.addEventListener('click', () => target.classList.add('hidden'));
  target.replaceChildren(element('span', '', message), dismiss); target.className = `notice${bad ? ' bad' : ''}`;
  if (!bad) noticeTimer = setTimeout(() => target.classList.add('hidden'), 3000);
}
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
  const identity = element('div', 'account-id'), name = element('div');
  name.append(element('h3', '', bot.id), element('p', '', `${bot.selfId} · ${bot.kind === 'mock' ? '模拟' : bot.kind}`));
  identity.append(element('div', 'avatar', bot.id.slice(0, 2).toUpperCase()), name);
  const state = bot.kind === 'qq' ? authLabels[bot.loginState] ?? bot.loginState ?? '未知' : bot.connected ? '已连接' : '未连接';
  top.append(identity, element('span', `badge${bot.connected ? '' : ' off'}`, state)); el.append(top);
  const meta = element('div', 'card-meta'); meta.append(element('span', '', `排队 ${bot.queuedActions}`), element('span', '', `执行 ${bot.runningActions}`), element('span', '', `事件 ${bot.queuedEvents}`));
  el.append(meta);
   if (bot.kind === 'qq') {
     const activity = element('div', 'card-meta');
     activity.append(element('span', '', `最近接收 ${bot.lastEventAt ? time(bot.lastEventAt) : '暂无'}`),
       element('span', '', `最近发送 ${bot.lastSendSuccessAt ? time(bot.lastSendSuccessAt) : '暂无'}`),
       element('span', '', `驱动重启 ${number(bot.restartCount)}`));
     if (bot.resources) activity.append(element('span', '', `QQ 内存 ${Math.round(bot.resources.memoryBytes / 1048576)} MB`)); el.append(activity);
    if (bot.protection) {
      const status = [];
      if (bot.protection.blocked) status.push(`拦截 ${number(bot.protection.blocked)}`);
      if (bot.protection.cooldownRemainingMs > 0) status.push(`冷却 ${Math.ceil(bot.protection.cooldownRemainingMs / 1000)}s`);
       if (bot.protection.autoLoginPaused) status.push('自动登录已暂停');
       if (bot.protection.unknown) status.push(`结果未知 ${number(bot.protection.unknown)}`);
      if (status.length) el.append(element('p', 'protection-state', status.join(' · ')));
    }
    const button = element('button', 'secondary', '登录管理');
    button.addEventListener('click', run(async () => { await showView('accounts'); $('auth-bot').value = bot.id; await refreshAuth(); })); el.append(button);
  }
  if (bot.lastError) el.append(element('p', 'error', bot.lastError)); return el;
}
function eventRow(item, detailed = false) {
  const event = item.event; const row = element(detailed ? 'details' : 'div', 'event-row');
  const head = element(detailed ? 'summary' : 'div', 'event-head');
  head.append(element('span', 'event-tag', String(event.post_type)), element('span', '', item.botId), element('span', 'event-id', `#${item.id}`), element('time', '', time(item.receivedAt)));
  const preview = event.raw_message ?? (event.message ? JSON.stringify(event.message) : [event.notice_type, event.request_type, event.meta_event_type].filter(Boolean).join(' · '));
  head.append(element('div', 'event-preview', preview || 'OneBot 事件')); row.append(head);
  if (detailed) row.append(element('pre', '', JSON.stringify(item, null, 2))); return row;
}
function empty(target, text = '暂无记录') { $(target).replaceChildren(element('p', 'empty', text)); }
function renderRecent() { recent.length ? $('recent-events').replaceChildren(...recent.slice(0, 8).map(v => eventRow(v))) : empty('recent-events', '暂无事件'); }
function renderPlugins() {
  const signature = JSON.stringify(summary.plugins);
  if (pluginSignature === signature) return;
  pluginSignature = signature;
  $('plugin-list').replaceChildren(...summary.plugins.map(plugin => {
    const card = element('article', 'plugin-card');
    const head = element('div', 'card-top'), name = element('div');
    name.append(element('h3', '', plugin.name), element('p', 'plugin-version', `${plugin.id} · ${plugin.version}`));
    head.append(name, element('span', `badge${plugin.enabled ? '' : ' off'}`, plugin.enabled ? '已启用' : '已停用'));
    card.append(head);
    if (plugin.commands.length) card.append(element('p', '', plugin.commands.map(n => `/${n}`).join('  ')));
    if (plugin.errors) card.append(element('p', 'error', `异常 ${number(plugin.errors)}`));
    const permissions = element('details', 'plugin-permissions');
    permissions.append(element('summary', '', '权限'), element('p', '', plugin.allowActions.join(', ') || '无'));
    card.append(permissions);
    if (plugin.lastError) card.append(element('p', 'error', plugin.lastError));
    const actions = element('div', 'plugin-actions');
    for (const [action, label] of [[plugin.enabled ? 'disable' : 'enable', plugin.enabled ? '停用' : '启用'], ...(plugin.reloadable ? [['reload', '重载']] : [])]) {
      const button = element('button', 'secondary', label);
      button.addEventListener('click', run(async () => {
        button.disabled = true;
        try { await json(`/admin/plugins/${encodeURIComponent(plugin.id)}/${action}`, {}); await refresh(); notice(`${plugin.name} · ${label}`); }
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
  $('stat-failures').textContent = `失败 ${number(summary.stats.failures)}`;
  const seconds = Math.floor(summary.uptimeMs / 1000); $('stat-uptime').textContent = seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m` : `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m`;
  $('stat-memory').textContent = `${summary.memoryMb} MB · ${summary.node}`;
  $('account-count').textContent = number(summary.bots.length);
  $('bots').replaceChildren(...summary.bots.map(card));
  selectOptions('action-bot', summary.bots); selectOptions('events-bot', summary.bots, true);
  const demos = summary.bots.filter(b => b.kind === 'mock'); selectOptions('demo-bot', demos);
  $('demo-form').querySelector('button').disabled = demos.length === 0;
  $('demo-form').closest('.playground').classList.toggle('hidden', demos.length === 0);
  const natives = summary.bots.filter(b => b.kind === 'qq'); selectOptions('auth-bot', natives);
  for (const id of ['auth-login', 'auth-logout', 'auth-restart', 'auth-refresh']) $(id).disabled = natives.length === 0;
  if (currentView === 'accounts') await refreshAuth();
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
    const result = [item.message_id && `消息 ${item.message_id}`, item.file_id && `文件 ${item.file_id}`, item.forward_id && `转发 ${item.forward_id}`].filter(Boolean).join(' · ');
    for (const value of [time(item.time), item.bot_id, item.action, `${item.outcome || item.status} / ${item.retcode}${result ? ` · ${result}` : ''}`,
      `${item.duration_ms} ms（排队 ${item.queue_ms ?? 0} / 执行 ${item.execution_ms ?? 0}）`, item.source]) tr.append(element('td', '', value));
    return tr;
  }));
}
async function logs() { $('log-list').textContent = (await json('/admin/logs')).map(v => `${v.time}  ${v.level.toUpperCase()}  ${v.message}${v.details ? `  ${JSON.stringify(v.details)}` : ''}`).join('\n') || '暂无日志'; }
async function deliveries() {
  const items = await json('/admin/dead-letters');
  if (!items.length) { empty('delivery-list', '暂无失败投递'); return; }
  $('delivery-list').replaceChildren(...items.map(item => {
    const row = element('div', 'delivery-item'); row.append(element('p', '', `#${item.id} · ${item.target_id} · ${item.bot_id} · 重试 ${item.attempts}`), element('p', 'error', item.last_error));
    const button = element('button', 'secondary', '重试'); button.addEventListener('click', run(async () => { await json(`/admin/dead-letters/${item.id}/retry`, {}); await deliveries(); notice('已加入队列'); })); row.append(button); return row;
  }));
}
async function showView(name) {
  if (!labels[name]) return;
  currentView = name;
  document.querySelectorAll('.view').forEach(el => el.classList.toggle('hidden', el.id !== `view-${name}`));
  document.querySelectorAll('.nav').forEach(el => {
    const active = el.dataset.view === name; el.classList.toggle('active', active);
    if (active) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current');
  });
  document.title = name === 'overview' ? 'YukinoBridge' : `${labels[name]} · YukinoBridge`;
  if (name === 'events') await queryEvents();
  if (name === 'accounts') await refreshAuth();
  if (name === 'plugins') { await refresh(); renderPlugins(); }
  if (name === 'audit') await audit();
  if (name === 'logs') await logs();
  if (name === 'deliveries') await deliveries();
}
async function connectStream() {
  streamAbort?.abort(); const controller = new AbortController(); streamAbort = controller;
  try {
    const response = await api('/admin/stream', undefined, controller.signal);
    $('connection-dot').classList.remove('off'); $('connection-text').textContent = '已连接';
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
  } catch (error) { if (!controller.signal.aborted) notice(`事件流中断：${error.message}`, true); }
  if (!controller.signal.aborted) { $('connection-dot').classList.add('off'); $('connection-text').textContent = '已断开'; }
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
$('logout').addEventListener('click', () => { loggedIn = false; clearInterval(refreshTimer); clearTimeout(noticeTimer); streamAbort?.abort(); token = ''; clearAuth(); $('notice').classList.add('hidden'); $('app').classList.add('hidden'); $('login').classList.remove('hidden'); $('token').focus(); });
document.querySelectorAll('[data-view]').forEach(el => el.addEventListener('click', run(() => showView(el.dataset.view))));
document.querySelectorAll('[data-goto]').forEach(el => el.addEventListener('click', run(() => showView(el.dataset.goto))));
$('refresh').addEventListener('click', run(async () => { await refresh(); recent = await json('/admin/events?limit=8'); renderRecent(); if (streamAbort?.signal.aborted === false) streamAbort.abort(); void connectStream(); notice('已刷新'); }));
$('events-refresh').addEventListener('click', run(() => queryEvents())); $('events-query').addEventListener('click', run(() => queryEvents(true)));
for (const id of ['events-bot', 'events-type']) $(id).addEventListener('change', run(() => queryEvents()));
$('audit-refresh').addEventListener('click', run(audit)); $('logs-refresh').addEventListener('click', run(logs)); $('deliveries-refresh').addEventListener('click', run(deliveries));
$('demo-form').addEventListener('submit', run(async event => {
  event.preventDefault(); await json('/admin/demo-message', { botId: $('demo-bot').value, text: $('demo-text').value }); await refresh(); notice('已发送');
}));
const authLabels = { stopped: '已停止', offline: '未登录', connecting: '连接中', qr: '等待扫码', confirm: '等待确认',
  online: '已登录', expired: '二维码过期', canceled: '已取消', captcha: '滑块验证', sms: '短信验证',
  device: '设备验证', failed: '登录失败', wrong_account: '账号不匹配',
  reconnecting: '重连中', login_required: '需要登录', crashed: '驱动已退出', session_error: '会话保存失败' };
const authHints = { online: '已登录', qr: '使用配置账号扫码', confirm: '请在手机确认', expired: '请重新扫码', canceled: '请重新扫码',
  captcha: '完成滑块验证', sms: '输入短信验证码', device: '完成设备验证', wrong_account: '请重启后使用配置账号登录',
  login_required: '请重新登录', failed: '请重试', connecting: '连接中', reconnecting: '重连中', session_error: '检查服务端日志' };
let authGeneration = 0;
let authDiagnostics;
const stageLabels = { connecting: '连接中', qr_pending: '等待扫码', confirmation_pending: '已扫码，等待手机确认',
  authenticating: '已确认，正在登录', captcha: '滑块验证', device: '设备验证', sms: '短信验证', online: '登录成功',
  login_rejected: 'SDK 返回登录拒绝', timeout: '二维码过期', sdk_error: 'SDK 异常', signing_error: '签名服务失败，请检查地址、协议版本与凭据', canceled: '已取消',
  wrong_account: '登录账号不匹配', unknown: '未提供明确失败原因' };
function diagnosticDetail(entry) {
  return [entry.source === 'process' ? '原生进程在登录期间退出' : stageLabels[entry.stage] ?? entry.stage,
    entry.code !== null ? `${entry.source === 'signer' ? '签名 HTTP ' : entry.source === 'login' ? '登录' : entry.source === 'qr_query' ? '扫码' : '事件'}状态码 ${entry.code}` : '',
    entry.exceptionType ?? ''].filter(Boolean).join(' · ');
}
function renderAuthDiagnostics(diagnostics) {
  authDiagnostics = diagnostics;
  $('auth-copy-diagnostics').disabled = !diagnostics;
  $('auth-attempt').textContent = diagnostics ? `尝试 ${diagnostics.attemptId} · ${new Date(diagnostics.startedAt).toLocaleString('zh-CN', { hour12: false })} · ${diagnostics.sdkVersion} · ${diagnostics.os}${diagnostics.buildCommit ? ` · ${diagnostics.buildCommit.slice(0, 12)}` : ''}` : '暂无登录尝试记录';
  $('auth-stage').textContent = diagnostics ? `当前阶段：${diagnosticDetail(diagnostics)} · ${diagnostics.elapsedMs} ms` : '';
  const failure = diagnostics?.lastFailure;
  $('auth-failure').textContent = failure ? `最近失败：${diagnosticDetail(failure)} · ${time(failure.time)}${failure.stage === 'timeout' ? '（未收到明确的登录拒绝码）' : ''}` : '';
  $('auth-timeline').replaceChildren(...(diagnostics?.events ?? []).map(entry => element('li', '', `${time(entry.time)} · +${entry.elapsedMs} ms · ${diagnosticDetail(entry)}`)));
}
function clearAuth() {
  authGeneration++; $('auth-qr').removeAttribute('src'); $('auth-qr').classList.add('hidden'); $('auth-hint').textContent = '暂无二维码';
  $('auth-verification').classList.add('hidden'); $('auth-link').removeAttribute('href');
  $('auth-captcha-form').classList.add('hidden'); $('auth-sms-form').classList.add('hidden');
  for (const id of ['auth-ticket', 'auth-randstr', 'auth-sms']) $(id).value = '';
  renderAuthDiagnostics(null);
}
async function refreshAuth() {
  const bot = $('auth-bot').value; if (!bot) { clearAuth(); $('auth-state').textContent = '未配置账号'; return; }
  const generation = ++authGeneration;
  let result;
  try { result = await json(`/admin/bots/${encodeURIComponent(bot)}/auth`); }
  catch (error) {
    if (generation === authGeneration) { clearAuth(); $('auth-state').textContent = '登录状态暂不可用'; }
    throw error;
  }
  if (generation !== authGeneration || !token || $('auth-bot').value !== bot) return;
  $('auth-state').textContent = authLabels[result.state] ?? result.state;
  renderAuthDiagnostics(result.diagnostics);
  $('auth-hint').textContent = authHints[result.state] ?? '点击「扫码登录」';
  const qr = typeof result.qrImage === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(result.qrImage) && ['qr', 'confirm'].includes(result.state);
  $('auth-qr').classList.toggle('hidden', !qr);
  if (qr) $('auth-qr').src = result.qrImage; else $('auth-qr').removeAttribute('src');
  let link;
  try { const url = new URL(result.url); if (['https:', 'http:'].includes(url.protocol)) link = url.href; } catch { /* no validation URL */ }
  $('auth-verification').classList.toggle('hidden', !link || !['captcha', 'device', 'sms'].includes(result.state));
  if (link) $('auth-link').href = link; else $('auth-link').removeAttribute('href');
  $('auth-captcha-form').classList.toggle('hidden', result.state !== 'captcha');
  $('auth-sms-form').classList.toggle('hidden', result.state !== 'sms');
}
async function manageAuth(operation, data = {}) {
  const bot = $('auth-bot').value; if (!bot) throw new Error('请先配置 QQ 原生账号');
  if (['login', 'logout', 'restart'].includes(operation)) clearAuth();
  await json(`/admin/bots/${encodeURIComponent(bot)}/auth/${operation}`, data); await refreshAuth(); await refresh();
}
$('auth-copy-diagnostics').addEventListener('click', run(async () => {
  if (!authDiagnostics) return;
  await navigator.clipboard.writeText(JSON.stringify(authDiagnostics, null, 2)); notice('已复制脱敏登录诊断');
}));
$('auth-bot').addEventListener('change', run(async () => { clearAuth(); await refreshAuth(); }));
$('auth-refresh').addEventListener('click', run(refreshAuth));
for (const operation of ['login', 'logout', 'restart']) $('auth-' + operation).addEventListener('click', run(async event => {
  const button = event.currentTarget; button.disabled = true;
  try { await manageAuth(operation); } finally { button.disabled = false; }
}));
$('auth-captcha-form').addEventListener('submit', run(async event => {
  event.preventDefault(); const ticket = $('auth-ticket').value.trim(), randstr = $('auth-randstr').value.trim();
  $('auth-ticket').value = ''; $('auth-randstr').value = ''; await manageAuth('captcha', { ticket, randstr });
}));
$('auth-sms-form').addEventListener('submit', run(async event => {
  event.preventDefault(); const code = $('auth-sms').value.trim(); $('auth-sms').value = ''; await manageAuth('sms', { code });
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
