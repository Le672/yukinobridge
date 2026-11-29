import assert from 'node:assert/strict';
import { configSchema } from 'yukinobridge/config';
import { YukinoBridgeServer } from 'yukinobridge/server';
import { Logger } from '../dist/log.js';

const apiToken = 'compiled-smoke-api-token-local-only';
const adminToken = 'compiled-smoke-admin-token-local-only';
const server = new YukinoBridgeServer(configSchema.parse({
  port: 0, database: ':memory:', apiToken, adminToken,
  bots: [{ id: 'smoke', selfId: 10000, type: 'mock' }],
  plugins: [{ path: './examples/plugins/welcome.mjs', allowActions: ['send_private_msg', 'send_group_msg'] }],
}), new Logger(true));
try {
  const { port } = await server.start(); const base = `http://127.0.0.1:${port}`;
  assert.ok(server.runtime.plugins.list().some(p => p.id === 'welcome' && p.enabled));
  const login = await fetch(base, { method: 'POST', headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'get_login_info', echo: { compiled: true } }) }).then(r => r.json());
  assert.equal(login.data.user_id, 10000); assert.deepEqual(login.echo, { compiled: true });
  const checkin = async () => {
    let dispose;
    const reply = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { dispose?.(); reject(new Error('compiled plugin reply timed out')); }, 3000);
      dispose = server.runtime.onEvent(entry => {
        if (entry.event.post_type !== 'message_sent') return;
        clearTimeout(timer); dispose(); resolve(entry.event);
      });
    });
    await fetch(`${base}/admin/demo-message`, { method: 'POST', headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ botId: 'smoke', text: '/checkin' }) });
    return reply;
  };
  assert.match(JSON.stringify((await checkin()).message), /签到成功/);
  assert.match(JSON.stringify((await checkin()).message), /已经签到/);
  console.log('Compiled smoke passed: HTTP login, SDK module loading, checkin and duplicate checkin.');
} finally { await server.close(); }
