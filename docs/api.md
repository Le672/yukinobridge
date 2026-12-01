# API 与配置

所有配置字段严格校验，未知字段报错。配置值 `env:NAME` 会从环境变量读取，不回写文件。读取失败时不会打印整个配置。

## 自有动作

均通过标准 OneBot 动作入口调用，使用 `apiToken`：

| 动作 | params | data |
| --- | --- | --- |
| `yukinobridge.get_runtime` | `{}` | YukinoBridge 运行状态、连接、统计、插件元数据 |
| `yukinobridge.get_events` | `{ after?: number, limit?: number }` | 当前账号事件；按 ID 升序；默认 100、最多 500 |
| `yukinobridge.get_capabilities` | `{}` | 标准/扩展目录、透明转发标志；原生 QQ 另返回 `implementedActions`、`outgoingSegments`、`backend`、`realAccountVerified`，映射清单不代表真实账号已验收 |
| `plugin.<id>.<name>` | 插件自定义 | 插件返回值 |
| `.handle_quick_operation` | `{ context: <event>, operation: {...} }` | `null`；错误以失败返回 |

普通 `get_version_info` / `get_status` 始终交给驱动。不要把传输 connected 当作 QQ online。`_async` / `_rate_limited` 动作后缀当前直接透传上游，不在核心中模拟语义，模拟驱动不实现这两个后缀。

内部失败码：`1400` 无效参数，`1403` 插件 SDK 动作未授权，`1404` 账号/插件/模拟动作不存在，`1429` 队列或背压限制，`1500` 内部/上游异常，`1502` 上游响应无效，`1503` 未连接/取消/关闭，`1504` 超时。上游自己的失败码原样返回。HTTP 鉴权/大小/方法等使用相应 HTTP 状态码；动作执行失败仍使用 HTTP 200 + OneBot `status: failed`。

## 管理接口

仅 `Authorization: Bearer <adminToken>`，同源访问。

| 方法 | 路径 | 描述 |
| --- | --- | --- |
| GET | `/healthz` | 无鉴权的进程存活探针，不是 QQ 就绪探针 |
| GET | `/admin/summary` | 状态和统计，不含配置令牌；原生账号的 `protection` 含拦截计数、写操作状态及冷却/自动登录暂停状态 |
| GET | `/admin/readiness` | 实查每个账号 QQ 在线与身份；全部满足 200，否则 503；仍不证明 Core/侧车业务可用 |
| GET | `/admin/bots/<id>/auth` | 仅原生 QQ：登录状态，以及当前二维码或验证链接 |
| POST | `/admin/bots/<id>/auth/login` | 仅原生 QQ：`{}` 发起扫码/已有会话登录，或 `{ password }` 提交 SDK 密码登录；受登录冷却和单一验证流程限制 |
| POST | `/admin/bots/<id>/auth/logout` | 仅原生 QQ：`{}` 退出登录，不删除本地会话 |
| POST | `/admin/bots/<id>/auth/captcha` | 仅原生 QQ：`{ ticket, randstr }`，必须处于滑块验证状态 |
| POST | `/admin/bots/<id>/auth/sms` | 仅原生 QQ：`{ code }`，必须处于短信验证状态 |
| POST | `/admin/bots/<id>/auth/restart` | 仅原生 QQ：`{}` 重启桥接进程；失败后按 `reconnectMs` 继续恢复 |
| GET | `/admin/events` | `botId`、`postType`、`after`、`limit`、`order=asc`；默认倒序 |
| GET | `/admin/stream` | SSE；id 为数据库事件 ID，不自动处理 Last-Event-ID；断线请查询事件接口补拉 |
| POST | `/admin/action` | `{ botId, request: { action, params?, echo? } }` |
| POST | `/admin/demo-message` | `{ botId, text, userId?, groupId? }`，仅 mock 账号 |
| GET | `/admin/audits` | 最近 100 次动作的元数据 |
| GET | `/admin/logs` | 当前进程最近 300 条日志 |
| GET | `/admin/dead-letters` | 最近 100 条死信 |
| POST | `/admin/dead-letters/<id>/retry` | 请求 `{}`，返回 `{ retried: boolean }` |
| POST | `/admin/plugins/<id>/enable` | 请求 `{}` |
| POST | `/admin/plugins/<id>/disable` | 请求 `{}` |
| POST | `/admin/plugins/<id>/reload` | 请求 `{}`，仅外部模块 |

## 上游配置

每项必须有唯一 `id`（字母数字下划线横线，最长 48）和唯一正整数 `selfId`。

| type | 附加字段 | 说明 |
| --- | --- | --- |
| `mock` | `nickname?` | 本地内存好友/群/消息，不登录 QQ |
| `qq` | `assemblyPath?, dataDirectory?, sessionKeyEnv?, signServerUrl?, signServerProtocol?, signServerTokenEnv?, signServerTimeoutMs?, autoLogin?, mediaRoots?, maxMediaBytes?, reconnectMs?, protection?` | 本地 .NET 进程调用固定版 Lagrange.Core；默认手动登录与写操作保护，详见 [原生 QQ 接入](native-qq.md) |
| `ws` | `url, token, reconnectMs?` | 主动连接上游 Universal WS；指数退避与抖动，上限 30 秒 |
| `reverse-ws` | `token` | 接收 `/upstream/<id>`；令牌 + X-Self-ID + Universal 角色 |
| `http` | `url, token, eventToken, secret?` | 调用 `<url>/<action>`；事件 POST `/upstream/<id>/events` |
| `custom` | `module, options?` | 加载本地可信 ESM 的 `createDriver(config, hooks)`，详见 `examples/drivers/README.md` |

HTTP 模式的 `connected` 表示最近一次动作 HTTP 交互成功，不自动轮询 QQ 状态，不能据此推断持续在线。后续动作会尝试恢复，不需要重启。

## 全局配置默认值

| 字段 | 默认值 |
| --- | --- |
| `host` / `port` | `127.0.0.1` / `5700`，测试可使用 `0` 自动端口 |
| `allowRemote` | `false`，监听非回环 IP 必须显式开启 |
| `database` | `./data/yukinobridge.sqlite` |
| `actionTimeoutMs` | `15000` |
| `mediaActionTimeoutMs` / `forwardActionTimeoutMs` | `80000` / `110000` |
| `actionQueueTimeoutMs` | `5000`，到期删除待执行动作，不再提交 |
| `apiAllowActions` / `apiClients` | `["*"]` / `[]`；凭据读取需逐项授权；调用方令牌按账号和动作授权 |
| `maxBodyBytes` | `2097152`，同时限制 WS 单帧与 HTTP 上游响应 |
| `maxConcurrentActions` | 每账号 `16` |
| `maxQueuedActions` | 每账号 `256` |
| `rateLimitPerMinute` | `600`，按远端 IP/接口类别，WS 按连接计数 |
| `heartbeatMs` | `15000` |
| `retentionDays` | `7` |
| `owners` | `[]`，没有 owner QQ 号 |
| `webhooks` / `reverseClients` / `plugins` | `[]` |

其他固定边界：下游 WS 最多 128 条连接；每连接最多 32 个在途动作；管理 SSE 最多 16 条；事件插件等待队列每账号 512；慢 WS 消费方缓冲超过 `4 × maxBodyBytes` 时断开；插件默认执行预算 10 秒。不是负载测试结果。

动作信封可附 `timeout_ms`（1–300000），表示包含桥接排队的等待预算；执行取配置上限与剩余预算的较小值。失败扩展字段 `execution` 区分 `rejected` 与 `unknown`，仅明确拒绝且 `retryable: true` 的 1429 可以按 `retry_after_ms` 有限延期。成功可附 `timings.mediaPreparationMs/sdkMs`，未采集阶段为 null。

`apiClients` 项为 `{ id, token, botIds, allowActions, receiveEvents? }`。令牌必须互异；`receiveEvents` 默认 false，控制 WS 事件流，HTTP 历史读取另受动作授权。快速操作的子动作仍受原调用方授权。部署与超时配合见 [替换实施](snowluma-migration.md)。
