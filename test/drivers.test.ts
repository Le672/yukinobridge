import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import type { TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import { setup, API, ADMIN, UPSTREAM, connect, eventually, sample } from './helpers.js';
import { signature } from '../src/util.js';

async function wsUpstream(t: TestContext) {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 }); await once(wss, 'listening');
  t.after(async () => { for (const ws of wss.clients) ws.terminate(); await new Promise<void>(r => wss.close(() => r())); });
  return { wss, url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}` };
}

test('upstream WS forwards unknown extensions, preserves response fields and remaps echoes', async t => {
  const { wss, url } = await wsUpstream(t); let receivedEcho: unknown, authorization: unknown;
  wss.on('connection', (ws, req) => {
    authorization = req.headers.authorization;
    ws.on('message', raw => { const request = JSON.parse(raw.toString()); receivedEcho = request.echo;
      ws.send(JSON.stringify({ status: 'ok', retcode: 0, data: { action: request.action, params: request.params }, extension: 'untouched', echo: request.echo })); });
  });
  const { api, server } = await setup(t, { bots: [{ id: 'alpha', selfId: 10000, type: 'ws', url, token: UPSTREAM, reconnectMs: 100 }] });
  await eventually(() => !!server.runtime.drivers.get('alpha')?.status().connected);
  const response = await (await api('/', { action: 'future_vendor_extension', params: { nested: { a: [1, 2] } }, echo: { original: 1 } })).json();
  assert.equal(response.extension, 'untouched'); assert.deepEqual(response.echo, { original: 1 });
  assert.deepEqual(response.data.params, { nested: { a: [1, 2] } });
  assert.equal(typeof receivedEcho, 'string'); assert.equal(authorization, `Bearer ${UPSTREAM}`);
});
test('upstream WS rejects spoofed event identities and reconnects', async t => {
  const { wss, url } = await wsUpstream(t); let connections = 0;
  wss.on('connection', ws => { connections++; ws.send(JSON.stringify(sample({ self_id: 999 }))); });
  const { server } = await setup(t, { bots: [{ id: 'alpha', selfId: 10000, type: 'ws', url, token: UPSTREAM, reconnectMs: 100 }] });
  await eventually(() => connections === 1); await eventually(() => server.runtime.logger.entries().some(v => v.message.includes('驱动异常')));
  assert.equal(server.runtime.store.events().length, 0);
  [...wss.clients][0]!.terminate();
  await eventually(() => connections >= 2 && server.runtime.drivers.get('alpha')!.status().connected);
  assert.equal(server.runtime.drivers.get('alpha')!.status().connected, true);
});
test('upstream timeout is bounded and a message mutation is not retried', async t => {
  const { wss, url } = await wsUpstream(t); let received = 0;
  wss.on('connection', ws => ws.on('message', () => { received++; }));
  const { api, server } = await setup(t, { actionTimeoutMs: 80, bots: [{ id: 'alpha', selfId: 10000, type: 'ws', url, token: UPSTREAM, reconnectMs: 100 }] });
  await eventually(() => !!server.runtime.drivers.get('alpha')?.status().connected);
  const response = await (await api('/send_private_msg', { user_id: 1, message: 'send exactly once' })).json();
  assert.equal(response.retcode, 1504); assert.equal(received, 1); assert.equal(server.runtime.drivers.get('alpha')!.status().pending, 0);
});
test('reverse upstream uses authenticated universal socket and correlates actions', async t => {
  const { server, wsBase, api } = await setup(t, { bots: [{ id: 'alpha', selfId: 10000, type: 'reverse-ws', token: UPSTREAM }] });
  const ws = await connect(`${wsBase}/upstream/alpha`, UPSTREAM, { 'X-Self-ID': '10000', 'X-Client-Role': 'Universal' }); t.after(() => ws.terminate());
  ws.on('message', raw => { const req = JSON.parse(raw.toString()); ws.send(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 10000 }, echo: req.echo })); });
  assert.equal((await (await api('/get_login_info')).json()).data.user_id, 10000);
  ws.send(JSON.stringify(sample())); await eventually(() => server.runtime.store.events().length === 1);
});
test('reverse upstream rejects incorrect X-Self-ID', async t => {
  const { wsBase } = await setup(t, { bots: [{ id: 'alpha', selfId: 10000, type: 'reverse-ws', token: UPSTREAM }] });
  const ws = new WebSocket(`${wsBase}/upstream/alpha`, { headers: { Authorization: `Bearer ${UPSTREAM}`, 'X-Self-ID': '999' } }); ws.on('error', () => undefined);
  const [, response] = await once(ws, 'unexpected-response'); assert.equal(response.statusCode, 400); response.resume(); ws.terminate();
});
test('HTTP upstream forwards actions and authenticates inbound HMAC events', async t => {
  const requests: Array<{ path: string; auth: string | undefined; body: unknown }> = [];
  const upstream = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    requests.push({ path: req.url!, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) });
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { online: true } }));
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  t.after(() => new Promise<void>(r => { upstream.closeAllConnections(); upstream.close(() => r()); }));
  const secret = 'http-secret-longer-than-16';
  const { base, api, server } = await setup(t, { bots: [{ id: 'alpha', selfId: 10000, type: 'http', url: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`, token: UPSTREAM, eventToken: API, secret }] });
  await api('/set_msg_emoji_like', { message_id: 9, emoji_id: '66' });
  assert.equal(requests.at(-1)?.path, '/set_msg_emoji_like'); assert.equal(requests.at(-1)?.auth, `Bearer ${UPSTREAM}`);
  const body = JSON.stringify(sample());
  const invalid = await fetch(`${base}/upstream/alpha/events`, { method: 'POST', headers: { Authorization: `Bearer ${API}`, 'X-Signature': 'invalid' }, body }); assert.equal(invalid.status, 403);
  const good = await fetch(`${base}/upstream/alpha/events`, { method: 'POST', headers: { Authorization: `Bearer ${API}`, 'X-Signature': signature(body, secret) }, body }); assert.equal(good.status, 200);
  assert.equal(server.runtime.store.events().length, 1);
});
test('outbound reverse WS sends OneBot headers, lifecycle and accepts API calls', async t => {
  const { wss, url } = await wsUpstream(t); const connection = once(wss, 'connection');
  const { server } = await setup(t, { reverseClients: [{ id: 'downstream', botId: 'alpha', url, token: API }] });
  const [ws, req] = await connection as [WebSocket, { headers: Record<string, string> }];
  assert.equal(req.headers['x-self-id'], '10000'); assert.equal(req.headers['x-client-role'], 'Universal'); assert.equal(req.headers.authorization, `Bearer ${API}`);
  const response = new Promise<Record<string, unknown>>(resolve => { ws.on('message', raw => { const value = JSON.parse(raw.toString()); if (value.echo === 'reverse-test') resolve(value); }); });
  ws.send(JSON.stringify({ action: 'get_login_info', echo: 'reverse-test' }));
  assert.equal((await response).status, 'ok'); assert.equal(server.runtime.bots().length, 1);
});
test('shutdown cancels pending upstream actions and can be called twice', async t => {
  const { wss, url } = await wsUpstream(t); wss.on('connection', ws => ws.on('message', () => undefined));
  const { server } = await setup(t, { bots: [{ id: 'alpha', selfId: 10000, type: 'ws', url, token: UPSTREAM }] });
  await eventually(() => !!server.runtime.drivers.get('alpha')?.status().connected);
  const pending = server.runtime.call('alpha', { action: 'get_status' });
  await eventually(() => server.runtime.drivers.get('alpha')!.status().pending === 1);
  await Promise.all([server.close(), server.close()]); assert.equal((await pending).retcode, 1503);
});
test('admitted concurrent upstream actions finish without accumulating signal listeners', async t => {
  const warnings: Error[] = []; const onWarning = (warning: Error) => { if (warning.name === 'MaxListenersExceededWarning') warnings.push(warning); };
  process.on('warning', onWarning); t.after(() => process.off('warning', onWarning));
  const { wss, url } = await wsUpstream(t);
  wss.on('connection', ws => ws.on('message', raw => {
    const request = JSON.parse(raw.toString());
    setTimeout(() => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ status: 'ok', retcode: 0, data: null, echo: request.echo })); }, 10);
  }));
  const { server } = await setup(t, { bots: [{ id: 'alpha', selfId: 10000, type: 'ws', url, token: UPSTREAM }] });
  await eventually(() => !!server.runtime.drivers.get('alpha')?.status().connected);
  const results = await Promise.all(Array.from({ length: 48 }, (_, echo) => server.runtime.call('alpha', { action: 'get_status', echo })));
  assert.ok(results.every(r => r.status === 'ok')); assert.equal(server.runtime.drivers.get('alpha')!.status().pending, 0);
  assert.equal(warnings.length, 0);
});
