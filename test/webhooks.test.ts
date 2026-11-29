import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { setup, sample, eventually } from './helpers.js';
import { signature } from '../src/util.js';

test('webhooks send stable delivery IDs, HMAC and process quick replies', async t => {
  let body = '', hmac: string | undefined, delivery: string | undefined;
  const receiver = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    body = Buffer.concat(chunks).toString(); hmac = req.headers['x-signature'] as string; delivery = req.headers['x-yukinobridge-delivery'] as string;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(JSON.parse(body).post_type === 'message' ? { reply: 'quick reply' } : {}));
  });
  receiver.listen(0, '127.0.0.1'); await once(receiver, 'listening');
  t.after(() => new Promise<void>(r => { receiver.closeAllConnections(); receiver.close(() => r()); }));
  const secret = 'test-hook-secret-at-least-16';
  const { server } = await setup(t, { webhooks: [{ id: 'receiver', botId: 'alpha', url: `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`, secret }] });
  server.runtime.ingest('alpha', sample());
  await eventually(() => server.runtime.store.events({ postType: 'message_sent' }).length === 1);
  assert.equal(hmac, signature(body, secret)); assert.ok(Number(delivery) >= 1);
  assert.match(JSON.stringify(server.runtime.store.events({ postType: 'message_sent' })[0]!.event.message), /quick reply/);
});
test('failed webhook enters dead letter queue and can be retried', async t => {
  let fail = true;
  const receiver = createServer((_req, res) => { res.writeHead(fail ? 503 : 204); res.end(); });
  receiver.listen(0, '127.0.0.1'); await once(receiver, 'listening');
  t.after(() => new Promise<void>(r => { receiver.closeAllConnections(); receiver.close(() => r()); }));
  const { server } = await setup(t, { webhooks: [{ id: 'receiver', botId: 'alpha', url: `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`, maxAttempts: 1 }] });
  server.runtime.ingest('alpha', sample()); await eventually(() => server.runtime.store.deadLetters().length === 1);
  const id = Number(server.runtime.store.deadLetters()[0]!.id); fail = false;
  assert.ok(server.runtime.store.retryDelivery(id));
  await eventually(() => server.runtime.store.stats().pendingDeliveries === 0, 3000); assert.equal(server.runtime.store.deadLetters().length, 0);
});
