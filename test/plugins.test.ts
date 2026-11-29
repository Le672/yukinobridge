import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { Logger } from '../src/log.js';
import { PluginManager, definePlugin } from '../src/plugins.js';
import { ok } from '../src/protocol.js';
import { sample, temporaryDirectory } from './helpers.js';

function manager(t: import('node:test').TestContext, owners: number[] = [], budget = 100) {
  const store = new Store(':memory:'); const calls: string[] = [];
  const manager = new PluginManager(store, new Logger(true), async (_id, request) => { calls.push(request.action); return ok(); }, owners, budget);
  t.after(async () => { await manager.stop(); store.close(); }); return { manager, calls, store };
}
test('plugin SDK enforces configured action grants and isolates storage', async t => {
  const { manager: plugins, calls, store } = manager(t);
  await plugins.install(definePlugin({ id: 'safe', name: 'safe', version: '1', setup(ctx) {
    ctx.command('safe', 'safe', async c => { await c.call('set_group_kick', {}); });
    ctx.storage.set('key', 1);
  } }), ['send_private_msg']);
  await plugins.handle('alpha', sample({ message: '/safe' }));
  assert.equal(calls.length, 0); assert.equal(plugins.list()[0]!.errors, 1); assert.equal(store.kvGet('safe', 'key', 0), 1);
  assert.equal(store.kvGet('other', 'key', 0), 0);
});
test('owner-only and group-only commands check event context', async t => {
  const { manager: plugins, calls } = manager(t, [20001]);
  await plugins.install({ id: 'guard', name: 'guard', version: '1', setup(ctx) {
    ctx.command('guard', 'guard', async c => { await c.reply('ok'); }, { ownerOnly: true, groupOnly: true });
  } }, ['send_group_msg']);
  await plugins.handle('alpha', sample({ message: '/guard' }));
  await plugins.handle('alpha', sample({ message: '/guard', user_id: 999, group_id: 30001 }));
  assert.equal(calls.length, 0);
  await plugins.handle('alpha', sample({ message: '/guard', group_id: 30001 })); assert.deepEqual(calls, ['send_group_msg']);
});
test('failed setup cleans resources and releases reserved commands', async t => {
  const { manager: plugins } = manager(t); let cleaned = 0;
  await assert.rejects(plugins.install({ id: 'bad', name: 'bad', version: '1', setup(ctx) {
    ctx.onDispose(() => { cleaned++; }); ctx.command('hello', 'x', () => undefined); throw new Error('setup failed');
  } }, []), /setup failed/);
  assert.equal(cleaned, 1); assert.equal(plugins.list().length, 0);
  await plugins.install({ id: 'good', name: 'good', version: '1', setup(ctx) { ctx.command('hello', 'x', () => undefined); } }, []);
});
test('a faulty or slow plugin cannot prevent later plugins from handling an event', async t => {
  const { manager: plugins } = manager(t, [], 25); let reached = false;
  await plugins.install({ id: 'slow', name: 'slow', version: '1', setup(ctx) { ctx.on('message', () => new Promise(() => undefined)); } }, []);
  await plugins.install({ id: 'next', name: 'next', version: '1', setup(ctx) { ctx.on('message.private', () => { reached = true; }); } }, []);
  await plugins.handle('alpha', sample()); assert.ok(reached); assert.equal(plugins.list()[0]!.errors, 1);
});
test('custom plugin actions use their namespace', async t => {
  const { manager: plugins } = manager(t);
  await plugins.install({ id: 'custom', name: 'custom', version: '1', setup(ctx) { ctx.action('add', (_id, p) => Number(p.a) + Number(p.b)); } }, []);
  assert.ok(plugins.hasAction('plugin.custom.add')); assert.equal(await plugins.execute('alpha', 'plugin.custom.add', { a: 2, b: 3 }), 5);
  assert.equal(plugins.hasAction('plugin.custom.add.extra'), false);
  await assert.rejects(plugins.execute('alpha', 'plugin.custom.add.extra', {}), /不存在/);
});
test('external reload updates implementation and failed setup rolls back the old plugin', async t => {
  const { manager: plugins } = manager(t); const dir = await temporaryDirectory('yukinobridge-plugin-');
  t.after(() => rm(dir, { recursive: true, force: true })); const path = join(dir, 'plugin.mjs');
  const source = (version: number, fail = false) => `export default { id: 'external', name: 'external', version: '${version}', setup(ctx) { ${fail ? "throw new Error('bad update');" : `ctx.action('version', () => ${version});`} } };`;
  await writeFile(path, source(1)); await plugins.load(path, []);
  assert.equal(await plugins.execute('alpha', 'plugin.external.version', {}), 1);
  await writeFile(path, source(2)); await plugins.reload('external'); assert.equal(await plugins.execute('alpha', 'plugin.external.version', {}), 2);
  await writeFile(path, source(3, true)); await assert.rejects(plugins.reload('external'), /bad update/);
  assert.equal(await plugins.execute('alpha', 'plugin.external.version', {}), 2);
});
