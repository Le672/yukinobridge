import test from 'node:test';
import assert from 'node:assert/strict';
import { actionTimeout } from '../src/actions.js';
import type { ActionRequest } from '../src/protocol.js';
import { action, ADMIN, configuration, connect, sample, setup } from './helpers.js';

test('timeout profiles give uploads and nested media their own budgets', () => {
  const config = configuration();
  assert.equal(actionTimeout(config, { action: 'send_private_msg', params: { message: 'hello' } }), 15000);
  assert.equal(actionTimeout(config, { action: 'send_group_msg', params: { message: '[CQ:video,file=x,thumb=y]' } }), 80000);
  assert.equal(actionTimeout(config, { action: 'upload_private_file' }), 80000);
  assert.equal(actionTimeout(config, { action: 'send_group_forward_msg' }), 110000);
});

test('caller grants apply to HTTP, WebSocket, quick operations, events and account identity', async t => {
  const token = 'test-read-only-client-token-32-chars';
  const { api, wsBase, server } = await setup(t, {
    bots: [{ id: 'alpha', selfId: 10000, type: 'mock' }, { id: 'beta', selfId: 10001, type: 'mock' }],
    apiClients: [{ id: 'reader', token, botIds: ['alpha'], allowActions: ['get_login_info', '.handle_quick_operation'] }],
  });
  assert.equal((await (await api('/onebot/alpha/get_login_info', undefined, token)).json()).data.user_id, 10000);
  assert.equal((await api('/onebot/beta/get_login_info', undefined, token)).status, 403);
  assert.equal((await (await api('/send_group_msg', { group_id: 1, message: 'denied' }, token)).json()).retcode, 1403);
  const ws = await connect(`${wsBase}/onebot/alpha/ws`, token); t.after(() => ws.terminate());
  assert.equal((await action(ws, { action: 'get_login_info', echo: 1 })).retcode, 0);
  assert.equal((await action(ws, { action: 'send_group_msg', params: { group_id: 1, message: 'denied' }, echo: 2 })).retcode, 1403);
  const quick = await action(ws, { action: '.handle_quick_operation', params: { context: { time: 1, self_id: 10000, post_type: 'message',
    message_type: 'private', user_id: 1 }, operation: { reply: 'denied' } }, echo: 3 });
  assert.equal(quick.retcode, 1403);
  assert.equal(server.runtime.store.events().length, 0);
  const frames: Record<string, unknown>[] = [];
  ws.on('message', data => frames.push(JSON.parse(data.toString()) as Record<string, unknown>));
  server.runtime.ingest('alpha', sample());
  await action(ws, { action: 'get_login_info', echo: 4 });
  assert.ok(frames.every(frame => !frame.post_type), 'an API-only caller must not receive event bodies');
  assert.equal((await api('/admin/summary', undefined, token)).status, 401);
  assert.equal((await (await api('/get_credentials')).json()).retcode, 1403);
  assert.equal((await api('/admin/summary', undefined, ADMIN)).status, 200);
});

test('audits separate receipt identifiers and report measured queue/execution percentiles', async t => {
  const { server } = await setup(t);
  server.runtime.store.audit('alpha', 'upload_group_file', { status: 'ok', retcode: 0, data: { file_id: 'file-only' } }, 20, 'api',
    { queueMs: 5, executionMs: 15, media: true, write: true });
  const row = server.runtime.store.audits()[0]!;
  assert.equal(row.message_id, null); assert.equal(row.file_id, 'file-only'); assert.equal(row.forward_id, null);
  const metrics = server.runtime.store.actionMetrics()[0]!;
  assert.equal(metrics.queueP95Ms, 5); assert.equal(metrics.executionP95Ms, 15); assert.equal(metrics.succeeded, 1);
  t.mock.method(server.runtime.drivers.get('alpha')!, 'call', async () => ({ status: 'async' as const, retcode: 0, data: null }));
  const scheduled = await server.runtime.call('alpha', { action: 'send_private_msg', params: { user_id: 1, message: 'scheduled' } });
  assert.equal(scheduled.status, 'async'); assert.equal(scheduled.execution, 'unknown');
  assert.equal(server.runtime.store.audits()[0]!.outcome, 'unknown');
});

test('business readiness checks QQ status and account identity behind admin authentication', async t => {
  const { api, server } = await setup(t);
  assert.equal((await api('/admin/readiness')).status, 401);
  assert.equal((await (await api('/admin/readiness', undefined, ADMIN)).json()).ready, true);
  t.mock.method(server.runtime.drivers.get('alpha')!, 'call', async (request: ActionRequest) => ({ status: 'ok' as const, retcode: 0,
    data: request.action === 'get_status' ? { online: true } : { user_id: 99999 } }));
  const mismatch = await api('/admin/readiness', undefined, ADMIN);
  assert.equal(mismatch.status, 503);
  assert.equal((await mismatch.json()).bots[0].identityMatches, false);
});

test('a caller deadline expires in the queue without later dispatch and constrains execution', async t => {
  const { server } = await setup(t, { maxConcurrentActions: 1 });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const budgets: number[] = [];
  t.mock.method(server.runtime.drivers.get('alpha')!, 'call', async (_request: ActionRequest, _signal: AbortSignal, timeoutMs: number) => {
    budgets.push(timeoutMs);
    if (budgets.length === 1) await gate;
    return { status: 'ok' as const, retcode: 0, data: {} };
  });
  const first = server.runtime.call('alpha', { action: 'get_status' });
  const expired = await server.runtime.call('alpha', { action: 'get_status', timeout_ms: 20 });
  assert.equal(expired.retcode, 1504); assert.equal(expired.execution, 'rejected'); assert.equal(budgets.length, 1);
  release(); await first;
  await server.runtime.call('alpha', { action: 'get_status', timeout_ms: 500 });
  assert.equal(budgets.length, 2); assert.ok(budgets[1]! <= 500);
});
