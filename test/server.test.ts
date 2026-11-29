import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import WebSocket from 'ws';
import { setup, API, ADMIN, connect, action, eventually, sample } from './helpers.js';

test('dashboard and health are public, admin and OneBot credentials are separate', async t => {
  const { base, api } = await setup(t);
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
  const html = await fetch(base); assert.match(await html.text(), /YukinoBridge/); assert.ok(html.headers.get('content-security-policy'));
  assert.equal((await fetch(`${base}/admin/summary`)).status, 401);
  assert.equal((await api('/admin/summary')).status, 401);
  assert.equal((await api('/get_login_info', undefined, ADMIN)).status, 401);
  assert.equal((await fetch(`${base}/admin/summary?access_token=${ADMIN}`)).status, 401);
  assert.equal((await api('/admin/summary', undefined, ADMIN)).status, 200);
});
test('JSON envelope preserves object echo, HTTP alias and query/form coercion work', async t => {
  const { base, api } = await setup(t); const echo = { object: ['a', 42, null] };
  const result = await (await api('/', { action: 'get_login_info', echo })).json();
  assert.deepEqual(result.echo, echo); assert.equal(result.data.user_id, 10000);
  const get = await (await api('/onebot/alpha/send_private_msg?user_id=123&message=00123')).json(); assert.equal(get.status, 'ok');
  const message = await (await api('/get_msg', { message_id: get.data.message_id })).json();
  assert.equal(message.data.message[0].data.text, '00123');
  const form = await fetch(`${base}/send_group_msg`, { method: 'POST', headers: { Authorization: `Bearer ${API}`, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ group_id: '30001', message: 'form' }) });
  assert.equal((await form.json()).status, 'ok');
});
test('invalid JSON, oversized bodies, invalid cursors and cross-origin requests are rejected', async t => {
  const { base, api } = await setup(t, { maxBodyBytes: 1024 });
  assert.equal((await fetch(`${base}/`, { method: 'POST', headers: { Authorization: `Bearer ${API}`, 'Content-Type': 'application/json' }, body: '{' })).status, 400);
  assert.equal((await api('/', { action: 'x', params: { value: 'x'.repeat(2000) } })).status, 413);
  assert.equal((await api('/admin/events?after=NaN', undefined, ADMIN)).status, 400);
  assert.equal((await fetch(`${base}/admin/summary`, { headers: { Authorization: `Bearer ${ADMIN}`, Origin: 'https://evil.invalid' } })).status, 403);
});
test('multi-account routing keeps events and self IDs isolated', async t => {
  const { api } = await setup(t, { bots: [{ id: 'alpha', selfId: 10000, type: 'mock' }, { id: 'beta', selfId: 10001, type: 'mock' }] });
  assert.equal((await (await api('/onebot/beta/get_login_info')).json()).data.user_id, 10001);
  await api('/admin/demo-message', { botId: 'beta', text: 'message' }, ADMIN);
  assert.equal((await (await api('/admin/events?botId=alpha', undefined, ADMIN)).json()).length, 0);
  const events = await (await api('/admin/events?botId=beta', undefined, ADMIN)).json(); assert.equal(events[0].event.self_id, 10001);
});
test('forward WebSocket correlates parallel echoes and receives live events', async t => {
  const { wsBase, server } = await setup(t); const ws = await connect(`${wsBase}/onebot/alpha/ws`); t.after(() => ws.terminate());
  const responses = await Promise.all(Array.from({ length: 8 }, (_, i) => action(ws, { action: 'get_login_info', echo: i })));
  assert.deepEqual(responses.map(r => r.echo), Array.from({ length: 8 }, (_, i) => i));
  const next = once(ws, 'message'); server.runtime.ingest('alpha', sample());
  assert.equal(JSON.parse((await next)[0].toString()).message_id, 1);
  ws.send('{bad'); const invalid = await once(ws, 'message'); assert.equal(JSON.parse(invalid[0].toString()).retcode, 1400);
});
test('websocket requires credentials and event-only socket ignores action requests', async t => {
  const { wsBase, server } = await setup(t);
  const denied = new WebSocket(`${wsBase}/onebot/alpha/ws`);
  const rejected = once(denied, 'unexpected-response'); denied.on('error', () => undefined);
  const [, response] = await rejected; assert.equal(response.statusCode, 401); response.resume(); denied.terminate();
  const ws = await connect(`${wsBase}/onebot/alpha/event`); t.after(() => ws.terminate());
  ws.send(JSON.stringify({ action: 'send_private_msg', params: { user_id: 3, message: 'must not run' } }));
  server.runtime.ingest('alpha', sample()); await eventually(() => server.runtime.store.events().length === 1);
  assert.equal(server.runtime.store.stats().actions, 0);
});
test('demo commands traverse plugins and generate an outbound message', async t => {
  const { api, server } = await setup(t);
  await api('/admin/demo-message', { botId: 'alpha', text: '/ping' }, ADMIN);
  await eventually(() => server.runtime.store.events({ postType: 'message_sent' }).length === 1);
  const response = server.runtime.store.events({ postType: 'message_sent' })[0]!.event;
  assert.match(JSON.stringify(response.message), /pong/);
  const audits = await (await api('/admin/audits', undefined, ADMIN)).json(); assert.equal(audits[0].source, 'plugin:essentials');
});
test('admin can disable and reenable plugins without duplicating commands', async t => {
  const { api, server } = await setup(t);
  assert.equal((await api('/admin/plugins/essentials/disable', {}, ADMIN)).status, 200);
  assert.equal(server.runtime.plugins.commands().length, 0);
  assert.equal((await api('/admin/plugins/essentials/enable', {}, ADMIN)).status, 200);
  assert.equal(server.runtime.plugins.commands().filter(c => c.name === 'ping').length, 1);
});
test('persistent cursor replay and metadata-only audits are exposed', async t => {
  const { api, server } = await setup(t); server.runtime.ingest('alpha', sample()); server.runtime.ingest('alpha', sample({ message_id: 2 }));
  const events = await (await api('/onebot/alpha/yukinobridge.get_events', { after: 1, limit: 10 })).json();
  assert.equal(events.data.length, 1); assert.equal(events.data[0].event.message_id, 2);
  await api('/get_login_info'); const audit = server.runtime.store.audits()[0]!;
  assert.ok(!('params' in audit)); assert.ok(!('token' in audit));
});
test('SSE receives persisted IDs and closes cleanly', async t => {
  const { base, server } = await setup(t); const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await fetch(`${base}/admin/stream`, { headers: { Authorization: `Bearer ${ADMIN}` }, signal: controller.signal });
  assert.match(response.headers.get('content-type')!, /text\/event-stream/);
  const reader = response.body!.getReader(); await reader.read(); const next = reader.read();
  server.runtime.ingest('alpha', sample()); const chunk = await next;
  assert.match(Buffer.from(chunk.value!).toString(), /id: 1\nevent: onebot/); await reader.cancel();
});
test('readiness identifies transport separately from QQ online state', async t => {
  const { api } = await setup(t);
  const result = await (await api('/admin/summary', undefined, ADMIN)).json();
  assert.equal(result.bots[0].connected, true); assert.equal(result.bots[0].online, undefined);
});
test('validation failures retain echo so clients can finish pending requests', async t => {
  const { api } = await setup(t); const echo = { request: [1, 'invalid'] };
  const response = await (await api('/', { action: 'get_login_info', params: [], echo })).json();
  assert.equal(response.retcode, 1400); assert.deepEqual(response.echo, echo);
});
