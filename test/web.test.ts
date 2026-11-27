import test from 'node:test';
import assert from 'node:assert/strict';
import { guard } from '../web/utils.js';

test('UI async form handlers cancel native submission synchronously', async () => {
  const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  let finished = false;
  const handler = guard(async (e: typeof event) => { e.preventDefault(); await Promise.resolve(); finished = true; }, error => { throw error; });
  handler(event);
  assert.equal(event.defaultPrevented, true, 'preventDefault must occur in the dispatch stack');
  await Promise.resolve(); assert.equal(finished, true);
});
test('UI action wrapper reports both synchronous throws and asynchronous failures', async () => {
  const errors: string[] = []; const report = (error: unknown) => errors.push((error as Error).message);
  guard(() => { throw new Error('sync'); }, report)();
  guard(async () => { throw new Error('async'); }, report)();
  await Promise.resolve(); assert.deepEqual(errors, ['sync', 'async']);
});
