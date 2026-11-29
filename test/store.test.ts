import test from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { DatabaseSync } from 'node:sqlite';
import { sample, temporaryDirectory } from './helpers.js';

test('events, account-isolated cursors, messages and KV survive reopen', async t => {
  const folder = await temporaryDirectory('yukinobridge-store-');
  const file = join(folder, 'store.sqlite'); let store = new Store(file);
  const first = store.append('alpha', sample(), []); store.append('beta', sample({ self_id: 2 }), []);
  const third = store.append('alpha', sample({ message_id: 3 }), []);
  store.kvSet('a', 'same', { nested: 1 }); store.kvSet('b', 'same', 2); store.close(); store = new Store(file);
  t.after(async () => { store.close(); await rm(folder, { recursive: true, force: true }); });
  assert.equal(store.events({ botId: 'alpha', after: first.id })[0]?.id, third.id);
  assert.equal(store.message('alpha', 3)?.message_id, 3); assert.equal(store.message('beta', 3), undefined);
  assert.deepEqual(store.kvGet('a', 'same', null), { nested: 1 }); assert.equal(store.kvGet('b', 'same', 0), 2);
  store.kvDelete('a', 'same'); assert.equal(store.kvGet('a', 'same', 'fallback'), 'fallback');
});
test('outbox creation is durable, retries have a terminal state and manual recovery', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  const event = store.append('alpha', sample(), ['hook']); const delivery = store.dueDeliveries()[0]!;
  assert.equal(delivery.eventId, event.id); assert.equal(delivery.targetId, 'hook');
  store.deliveryFailed(delivery.id, 1, 1, 'bad gateway', Date.now());
  assert.equal(store.dueDeliveries().length, 0); assert.equal(store.deadLetters().length, 1);
  assert.ok(store.retryDelivery(delivery.id)); assert.equal(store.dueDeliveries()[0]?.attempts, 0);
  store.deliveryDone(delivery.id); assert.equal(store.dueDeliveries().length, 0); assert.equal(store.stats().pendingDeliveries, 0);
});
test('event and outbox append roll back atomically', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  assert.throws(() => store.append('alpha', sample(), ['duplicate', 'duplicate']));
  assert.equal(store.events().length, 0); assert.equal(store.dueDeliveries().length, 0);
});
test('future database schemas are refused without rewriting their version', async t => {
  const folder = await temporaryDirectory('yukinobridge-future-');
  t.after(() => rm(folder, { recursive: true, force: true })); const path = join(folder, 'db.sqlite');
  const future = new DatabaseSync(path); future.exec('PRAGMA user_version=2'); future.close();
  assert.throws(() => new Store(path), /数据库版本/);
  const check = new DatabaseSync(path); assert.equal(check.prepare('PRAGMA user_version').get()!.user_version, 2); check.close();
});
