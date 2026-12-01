# YukinoBridge

面向 QQ 的多账号 OneBot 11 运行时与机器人开发框架。TypeScript + Node.js 原生 HTTP + WebSocket + SQLite，附本地管理控制台、插件 SDK 和集成测试。

**当前为 0.2.2 预发行版本。** 包含基于 `Lagrange.Core/2.1.3` 的实验性 QQ 原生驱动，通过本地 .NET 子进程映射登录、消息、媒体与部分群管理；也可连接已有 OneBot 协议端。原生路径已通过离线集成与自检，尚未完成真实账号端到端验收。没有 QQ 客户端注入代码或独立编写的 QQ 协议栈。详见 [原生 QQ 接入](docs/native-qq.md) 和 [功能与证据矩阵](docs/parity.md)。

## 立即运行

要求 Node.js **24.2+**（使用 `node:sqlite`，建议 Node 24 LTS），不需要 Python、Redis 或外部数据库。

```powershell
npm.cmd install
npm.cmd run demo
```

macOS / Linux 使用 `npm` 即可。Windows PowerShell 如果禁止 `.ps1` 脚本，用 `npm.cmd` 无需修改执行策略。

打开 `http://127.0.0.1:5700`，用终端打印的**管理令牌**登录。演示账号可以模拟接收 `/ping`、`/help`、`/echo 内容`、`/count`，并在控制台查看插件回复。演示不会登录或发送到真实 QQ。

演示令牌每次启动随机生成，不写入配置。可设置 `YUKINOBRIDGE_ADMIN_TOKEN` 和 `YUKINOBRIDGE_API_TOKEN` 固定令牌。两者均至少 16 字符且必须不同。

项目已更名为 YukinoBridge。旧部署升级时请按 [更名迁移说明](docs/renaming.md) 调整配置文件、环境变量、API 前缀和数据路径；会话加密密钥应继续使用原值。

## 下载发行包

[GitHub Releases](https://github.com/Le672/yukinobridge/releases) 提供包含编译产物、生产依赖及原生 QQ 程序集的 ZIP / tar.gz 运行包。安装 Node.js 24.2+ 后，解压并执行 `node dist/cli.js --demo` 即可，无需安装依赖或编译；原生 QQ 另需 .NET 10。压缩包不含 Node.js 或 .NET 运行时。详见 [运行包使用说明](docs/distribution.md)。

## 已实现

- **多账号运行时**：账号隔离路由、独立动作并发/等待队列、独立事件消费队列、优雅关闭。
- **上游连接**：主动连接 OneBot WebSocket、接收上游反向 Universal WebSocket、HTTP 动作调用 + HTTP 事件上报；支持加载本地自定义驱动模块。
- **实验性原生 QQ**：固定版本 Lagrange.Core、每账号 .NET 子进程、独立管理登录接口、加密会话与持久化消息索引；真实账号行为待验收。
- **原生 QQ 运行保护**：账号/会话写操作节流、重复提交拦截、失败冷却、登录冷却与恢复退避；控制台显示保护状态。
- **下游 OneBot 11**：HTTP JSON/表单/GET，正向 WebSocket API/Event/Universal，反向 WebSocket API/Event/Universal。
- **透明扩展**：未知扩展动作、参数、消息段、事件附加字段和响应附加字段保留；正确隔离和还原 `echo`。
- **插件 SDK**：命令、事件筛选、owner/group 限制、自定义动作、定时器、独立 KV 存储、启停、手动热重载及失败回滚。
- **事件日志**：SQLite WAL 持久化、账号/类型查询、递增游标补拉、默认保留 7 天、管理端 SSE 实时事件流。
- **Webhook outbox**：事件和投递任务同一事务、HMAC-SHA1、指数退避、稳定投递 ID、死信查询和重投。
- **快速操作**：回复、群聊 at、撤回、踢人、禁言、好友/群申请审批；真实执行依赖上游动作支持。
- **管理控制台**：运行概览、演示消息、事件 JSON、动作调试、插件启停/重载、调用审计、日志和死信恢复。
- **边界控制**：独立管理/API/上游令牌、默认本机监听、同源检查、载荷大小与速率限制、WebSocket 背压、超时与连接重建。

这些是当前项目功能，不代表其他项目缺少这些功能。插件是可信本地代码；异常捕获和协作式超时不等于进程隔离。

## 实验性原生 QQ 登录

从源码安装 .NET SDK 后执行 `npm.cmd run native:build` 和 `npm.cmd run native:test`；0.2.2 运行包已包含原生组件，只需 .NET 10 运行时。使用 `examples/configs/qq.json` 配置 `type: "qq"`、自己的 QQ 号及会话密钥环境变量，并按 [签名服务配置](docs/native-qq.md#签名服务配置) 提供匹配的签名服务，再从控制台“QQ 登录”发起扫码。完整启动命令、密钥保管、动作范围与验证边界见 [原生 QQ 接入](docs/native-qq.md)。

## 连接真实协议端

先让自己的 OneBot 11 协议端成功登录。复制示例配置，替换 QQ 号、端口和令牌；不要复制其他项目代码或依赖未核实的下载包。

```powershell
Copy-Item yukinobridge.example.json yukinobridge.json
$env:YUKINOBRIDGE_API_TOKEN = node -e "console.log(require('node:crypto').randomBytes(24).toString('hex'))"
$env:YUKINOBRIDGE_ADMIN_TOKEN = node -e "console.log(require('node:crypto').randomBytes(24).toString('hex'))"
$env:QQ_UPSTREAM_TOKEN = "与已有协议端一致的足够长令牌"
npm.cmd run build
npm.cmd start -- --config yukinobridge.json
```

`yukinobridge.example.json` 默认连接 `ws://127.0.0.1:3001`。这个端口是示例值，**不是对各项目默认端口的断言**。`selfId` 必须是已登录账号的真实 QQ 号；收到不同 `self_id` 的事件会拒绝入库。

- **上游正向 WS**：`type: "ws"`，配置 OneBot Universal WS 地址。
- **上游反向 WS**：见 `examples/configs/reverse-ws.json`，让协议端连接 `ws://127.0.0.1:5700/upstream/main`，携带令牌与正确的 `X-Self-ID`，角色为 `Universal`。暂不接受上游分离 API/Event 两条连接。
- **上游 HTTP**：见 `examples/configs/http.json`，动作地址使用 `url/<action>`，事件上报到 `/upstream/main/events`。`eventToken` 为入站鉴权，`secret` 验证原始请求体签名。

每个账号可选择不同类型的上游。多个框架进程不要共享同一个 SQLite 文件；当前版本面向单实例，不是分布式消费集群。

自定义接入通过 `type: "custom"` 和本地 `module` 加载 `createDriver(config, hooks)`，见 [自定义驱动契约](examples/drivers/README.md)。内置实验性原生接入使用单独的 `type: "qq"`。程序也可通过包的 `yukinobridge/server`、`yukinobridge/runtime`、`yukinobridge/config` 入口嵌入自己的应用。

## 给 NoneBot 等应用提供 OneBot

默认账号为 `bots[0]`，多账号建议使用明确路径：

| 用途 | 路径 |
| --- | --- |
| HTTP 动作 | `POST /onebot/main/send_group_msg` |
| HTTP 动作信封 | `POST /onebot/main`，请求 `{ "action": "get_login_info", "params": {}, "echo": 1 }` |
| 默认账号 HTTP | `POST /send_group_msg`、`GET /get_login_info`、`POST /` |
| 正向 Universal WS | `ws://127.0.0.1:5700/onebot/main/ws` |
| 正向 API / Event WS | `/onebot/main/api`、`/onebot/main/event` |
| 默认账号 WS | `/`、`/api`、`/event` |

HTTP / WS 通过 `Authorization: Bearer <apiToken>` 鉴权；协议入口也接受标准 `access_token` 查询参数。为避免日志暴露，优先使用 Header。管理接口只接受 Header 中的独立 `adminToken`。

需要框架主动连接应用时，配置 `reverseClients`。示例 NoneBot 路径为常见形态，必须与自己的适配器配置一致，当前未用真实 NoneBot 实例联调。

```json
{
  "id": "nonebot", "botId": "main",
  "url": "ws://127.0.0.1:8080/onebot/v11/ws",
  "token": "env:NONEBOT_TOKEN", "role": "Universal"
}
```

## 开发插件

先 `npm run build`，参考 `examples/plugins/welcome.mjs`。插件为 ESM 模块，默认导出一个定义对象；可使用 `dist/sdk.js` 提供的类型、消息段工厂与 `definePlugin`。

```javascript
import { definePlugin, segment } from '../../dist/sdk.js';
export default definePlugin({
  id: 'hello', name: '问候', version: '1.0.0',
  setup(ctx) {
    ctx.command('hello', '打个招呼', async c => {
      await c.reply([segment.text('你好，YukinoBridge。')]);
    });
  }
});
```

在 `plugins` 中填写路径并授予需要的 SDK 动作，例如 `allowActions: ["send_private_msg", "send_group_msg"]`。默认不授权任何动作。`["*"]` 允许全部 SDK 动作，应谨慎使用。本地插件可访问 Node.js 和网络，因此此清单**不是恶意代码沙箱**。SDK 详见 [插件开发](docs/plugins.md)。

## 验证与部署

```powershell
npm.cmd run verify
```

执行严格类型检查、自动化测试、构建和编译产物冒烟测试。覆盖 HTTP、双向 WS、echo、账号隔离、HMAC、快速回复、超时无重复发送、重连、事件重放、插件回滚、自定义驱动、持久化、前端表单和关闭。测试使用模拟 OneBot 服务，不证明真实 QQ 版本兼容。实际执行记录见 [validation.md](docs/validation.md)。

基线版本的 Windows/Linux、Node 24/26 四组 GitHub Actions CI 已通过。`Dockerfile` 已包含 Node + .NET 10 原生组件，并增加 Linux 镜像离线冒烟 CI；本次本机没有 Docker，新增容器检查尚待执行。WS 部署使用 `compose.yaml`，原生隔离部署使用 `compose.native.yaml` 与 `examples/configs/qq-container.json`。容器内监听需设置 `host: "0.0.0.0"`、`allowRemote: true`，宿主映射默认只绑定回环地址。

[SnowLuma 替换实施](docs/snowluma-migration.md) 包含 Core 大媒体引用、超时与安全延期、分类回执、调用方授权、备份、切换和回退流程；[契约表](docs/qq-contract.md) 列出真实账号待验收项与 SDK 事件缺口。

维护者可在干净的已提交工作区执行 `npm run release:package`，生成 `artifacts/release/v<version>/` 下的运行包、源码包、构建清单和 SHA-256。打包需要 Git、tar，以及 Linux/macOS 下的 zip 命令；脚本会安装并校验生产依赖，并对运行包做自检。版本对应输出目录已存在时拒绝覆盖。

数据库含消息正文，请按自己的数据保留要求保护 `data/`。`set_restart` 等动作透明转发给上游，不会重启 YukinoBridge；`get_version_info` / `get_status` 同样保留上游语义。YukinoBridge 自身状态使用 `yukinobridge.get_runtime`。连接状态表示传输连接，不等同于 QQ 在线。

## 项目结构

```text
src/
  drivers/       HTTP / WS / 反向 WS / 模拟 / 原生 QQ 驱动
  protocol.ts    OneBot 类型、CQ 编解码、参数处理
  runtime.ts     多账号动作和事件调度
  plugins.ts     插件生命周期、命令、存储与权限
  store.ts       SQLite 事件、审计与 outbox
  webhooks.ts    持久化投递与重试
  server.ts      HTTP / WS / 管理接口
  sdk.ts         插件和驱动类型导出
web/             无外部 CDN 的控制台
native/          基于 Lagrange.Core 的 .NET QQ 桥接进程
test/            自动化单元和集成测试
docs/            架构、接口、对标与演进计划
examples/        接入配置与插件示例
```

架构与可靠性限制：[architecture.md](docs/architecture.md) · API：[api.md](docs/api.md) · 对标与下一阶段：[parity.md](docs/parity.md)。
