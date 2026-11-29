import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { configSchema, loadConfig } from './config.js';
import { YukinoBridgeServer } from './server.js';
import { safeError } from './util.js';

const { values } = parseArgs({ options: { demo: { type: 'boolean' }, config: { type: 'string', short: 'c', default: 'yukinobridge.json' }, help: { type: 'boolean', short: 'h' } } });
if (values.help) {
  console.log('YukinoBridge\n  npm run demo                    本地模拟账号，无需 QQ\n  npm start -- --config FILE       使用配置启动\n  npm run dev -- --config FILE     开发模式');
} else {
  let server: YukinoBridgeServer | undefined;
  try {
    const config = values.demo ? configSchema.parse({
      apiToken: process.env.YUKINOBRIDGE_API_TOKEN ?? randomBytes(24).toString('hex'),
      adminToken: process.env.YUKINOBRIDGE_ADMIN_TOKEN ?? randomBytes(24).toString('hex'),
      bots: [{ id: 'demo', selfId: 10000, type: 'mock' }], database: './data/demo.sqlite',
      port: process.env.PORT ? Number(process.env.PORT) : 5700,
    }) : await loadConfig(values.config!);
    server = new YukinoBridgeServer(config); const address = await server.start();
    console.log(`\nYukinoBridge 0.2.0\n控制台: http://${address.host.includes(':') ? `[${address.host}]` : address.host}:${address.port}\n`);
    if (values.demo) {
      console.log('演示模式：消息不会发送到真实 QQ。令牌仅在本次进程有效（设置环境变量可固定）。');
      console.log(`管理令牌: ${config.adminToken}\nOneBot API 令牌: ${config.apiToken}\n`);
    }
    let stopping = false;
    const stop = () => {
      if (stopping) return; stopping = true;
      void server!.close().catch(error => { console.error(safeError(error)); process.exitCode = 1; });
    };
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
  } catch (error) {
    if (server) await server.close().catch(() => undefined);
    // Zod messages can contain input values. Do not dump a credential-bearing config.
    console.error(`启动失败: ${error && typeof error === 'object' && 'issues' in error ? '配置校验失败，请检查字段、令牌长度和账号唯一性' : safeError(error)}`);
    process.exitCode = 1;
  }
}
