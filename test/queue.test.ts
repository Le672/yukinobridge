import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { ActionQueue, withTimeout } from '../src/util.js';

test('bounded queue preserves FIFO and rejects overload', async () => {
  const queue = new ActionQueue(1, 2), order: number[] = [];
  let release!: () => void; const gate = new Promise<void>(r => { release = r; });
  const first = queue.run(async () => { await gate; order.push(1); });
  const second = queue.run(async () => { order.push(2); }); const third = queue.run(async () => { order.push(3); });
  await assert.rejects(queue.run(async () => undefined), /队列已满/);
  release(); await Promise.all([first, second, third]); assert.deepEqual(order, [1, 2, 3]);
});
test('closing a queue rejects pending work and prevents new work', async () => {
  const queue = new ActionQueue(1, 1); let release!: () => void;
  const first = queue.run(() => new Promise<void>(r => { release = r; }));
  await delay(0); const pending = assert.rejects(queue.run(async () => undefined), /关闭/);
  queue.close(); release(); await Promise.all([first, pending]); await assert.rejects(queue.run(async () => undefined), /关闭/);
});
test('timeouts and aborts complete without unhandled late rejections', async () => {
  await assert.rejects(withTimeout(delay(80), 10), /超时/);
  const aborter = new AbortController(); const waiting = assert.rejects(withTimeout(delay(80), 500, aborter.signal), /关闭/);
  aborter.abort(); await waiting;
});

test('queue deadlines and cancellation remove work before dispatch while preserving remaining FIFO', async () => {
  const queue = new ActionQueue(1, 4), sent: number[] = [];
  let release!: () => void;
  const first = queue.run(() => new Promise<void>(resolve => { release = resolve; }));
  await delay(0);
  const expired = queue.run(async () => { sent.push(1); }, { timeoutMs: 20 });
  const aborter = new AbortController();
  const canceled = queue.run(async () => { sent.push(2); }, { signal: aborter.signal });
  const aborted = assert.rejects(canceled, error => (error as { details?: { execution: string } }).details?.execution === 'rejected');
  aborter.abort();
  await assert.rejects(expired, /排队超时/);
  const last = queue.run(async () => { sent.push(3); });
  release(); await Promise.all([first, aborted, last]);
  assert.deepEqual(sent, [3]); assert.equal(queue.size, 0);
});
