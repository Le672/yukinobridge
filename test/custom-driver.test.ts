import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setup, temporaryDirectory } from './helpers.js';

test('local driver modules participate in account routing, events and action timeouts', async t => {
  const folder = await temporaryDirectory('yukinobridge-driver-');
  const module = join(folder, 'driver.mjs');
  await writeFile(module, `export function createDriver(config, hooks) {
    let connected=false;
    return { id:config.id, selfId:config.selfId,
      async start() { connected=true; hooks.onEvent({time:1,self_id:config.selfId,post_type:'notice',notice_type:'custom'}); },
      async stop() { connected=false; }, status() { return {connected,kind:'test-custom',pending:0}; },
      async call(req) { if(req.action==='wait_forever') return new Promise(()=>{});
        return {status:'ok',retcode:0,data:{driver:config.options.label,action:req.action}}; }
    };
  }`);
  const { api, server } = await setup(t, { actionTimeoutMs: 50, bots: [{ id: 'alpha', selfId: 10000, type: 'custom', module, options: { label: 'custom' } }] });
  // The module has no open file handles; removing it is safe before server teardown.
  t.after(() => rm(folder, { recursive: true, force: true }));
  const response = await (await api('/get_login_info')).json();
  assert.equal(response.data.driver, 'custom'); assert.equal(server.runtime.store.events()[0]!.event.notice_type, 'custom');
  const timeout = await (await api('/wait_forever')).json(); assert.equal(timeout.retcode, 1504);
});
