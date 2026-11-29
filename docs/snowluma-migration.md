# SnowLuma 替换实施与验收

本次改造基于 `00f13cf`，包含 YukinoBridge 和本机 Yukino Core 的发送链路。代码准备支持隔离联调；正式切换仍需要真实 QQ 登录、恢复与媒体验收。当前没有修改 VPS、生产账号或现有 SnowLuma。

## Linux 候选部署

`Dockerfile` 分别使用 Node 24 和 .NET 10 SDK 构建，以锁文件还原依赖，发布 framework-dependent 原生程序集。最终镜像含 Node、.NET 10 和 SQLite 原生依赖，使用 UID 1654，程序集路径固定为 `/app/native/qq/YukinoBridge.QQ.dll`。`compose.native.yaml` 与原有 WS 部署分开，使用独立数据卷、网络和回环端口 5701，根文件系统及配置只读。

在 Linux 测试宿主执行：

```sh
cp -n examples/configs/qq-container.json yukinobridge.native.json
# 编辑 selfId 为独立测试 QQ，首次保留 autoLogin: false。
node --input-type=module -e 'import {randomBytes} from "node:crypto"; import {writeFileSync} from "node:fs"; const hex=()=>randomBytes(24).toString("hex"); writeFileSync(".env", `YUKINOBRIDGE_API_TOKEN=${hex()}\nYUKINOBRIDGE_ADMIN_TOKEN=${hex()}\nYUKINOBRIDGE_SESSION_KEY=${randomBytes(32).toString("base64")}\n`, {flag:"wx",mode:0o600});'
install -d -m 2750 -o 10001 -g 10001 candidate-media
install -d -m 2770 -o 10001 -g 10001 candidate-media/core candidate-media/video candidate-media/manga
docker compose -f compose.native.yaml build
docker compose -f compose.native.yaml run --rm --no-deps --entrypoint node yukinobridge-candidate scripts/container-smoke.mjs
docker compose -f compose.native.yaml up -d
```

目录初始化需要宿主具备设置 UID/GID 的权限。默认共享 GID 10001 与 Core 的默认用户匹配；桥接通过 `group_add` 获得读取权限。不同侧车使用同一共享 GID，或按实际 UID/GID 调整目录及 `YUKINOBRIDGE_MEDIA_GID`。`.env` 创建命令拒绝覆盖已有文件；会话密钥应按版本稳定保管，重启时复用。

管理入口为 `http://127.0.0.1:5701`，远程访问沿用 SSH 隧道。测试 Core 与侧车接入名为 `yukinobridge-candidate` 的 Docker 网络，使用 `ws://yukinobridge-candidate:5700/onebot/main/ws` 或 `http://yukinobridge-candidate:5700/onebot/main/<action>`。可以通过 `YUKINOBRIDGE_CANDIDATE_NETWORK` 改名。测试消费者使用独立配置和数据卷。

`/healthz` 只检查 Node 服务。管理令牌访问 `/admin/readiness` 同时检查 `get_status.online` 和 `get_login_info.user_id`，任一不满足返回 503。Core 接收开关、视频与漫画消费者连接状态仍由各服务独立核对。

只读探测脚本：

```sh
# 通过服务环境注入 API 令牌，不将令牌放进命令行。
export YUKINOBRIDGE_CHECK_URL=http://127.0.0.1:5701
export YUKINOBRIDGE_EXPECTED_SELF_ID=测试QQ号
node scripts/candidate-check.mjs candidate-report.json
```

脚本使用 `wx` 创建报告，报告不含令牌、签名媒体链接或事件正文。它不会发消息、扫码或尝试恢复登录，也不代替端到端验收。`YUKINOBRIDGE_COMMIT` 和 `YUKINOBRIDGE_IMAGE_DIGEST` 可补充对应版本。

## Core 与侧车的媒体路径

Core 已增加 `yukino_core/shared_media.py`，在实际 `OneBotClient.call` 入口启用，覆盖普通发送、上传文件与嵌套 `node.content`，包含视频 `thumb`。在 Core 容器中配置：

```yaml
environment:
  YUKINO_BRIDGE_MEDIA_DIRECTORY: /media/core
  YUKINO_BRIDGE_MEDIA_PATH: /media/core
volumes:
  - ./candidate-media/core:/media/core
networks:
  - candidate
# 作为 Core 自己的 Compose 覆盖文件时，另声明：
# networks: {candidate: {external: true, name: yukinobridge-candidate}}
```

`MEDIA_DIRECTORY` 是写入目录，`MEDIA_PATH` 是桥接容器看到的同一目录；可用不同路径映射。本机不设置这些变量时保持现有传输方式。启用后，按最终 JSON UTF-8 字节数预检，并留 512 字节给预算字段及原生 IPC 封装。超过预算的内嵌媒体整体转换为引用，本地文件始终复制到共享目录。小内嵌附件可继续使用 Base64；只有文字/元数据仍超限时明确拒绝。

所有必需的本地附件均先检查存在、可读、单文件和动作总大小，再提交动作。共享文件以随机名称写入 `.part`，刷盘后原子更名为 `.ready`；`.ready` 本身就是完成标记。不得对生产者目录运行不识别租期的外部清理器。

| Core 环境变量 | 默认值 |
| --- | --- |
| `YUKINO_BRIDGE_MAX_REQUEST_BYTES` | 2096640（2 MiB 减 512） |
| `YUKINO_BRIDGE_MAX_MEDIA_BYTES` | 64 MiB / 文件 |
| `YUKINO_BRIDGE_MEDIA_QUOTA_BYTES` | 1 GiB / 生产者目录 |
| `YUKINO_BRIDGE_MEDIA_RETENTION_SECONDS` | 900 秒，未知结果的保留期 |

Core 的单动作媒体上限为 256 MiB、最多 200 个引用。配套桥接 `maxMediaBytes` / `maxActionMediaBytes` 默认分别为 64 / 256 MiB。原生读取本地媒体使用只读流，减少重复整份内存复制；SDK 上传过程的内存仍需实测。

租期先覆盖调用预算及保留期；活动操作不清理，成功后再保留 30 秒，明确拒绝则删除，结果未知保留至有限期限。重启后用文件到期时间清理。本实现每个生产者需要独占其写入子目录；多个 Core 进程应使用不同子目录与各自配额。

视频侧车写入 `/media/video`，漫画写入 `/media/manga`，同一子目录以只读方式挂到桥接，提交这些目录下的路径。两个侧车的独立实现未在本次工作区找到，不能声称已修改其运行配置。对保留远程 URL 的调用，按实际来源配置 `mediaUrlOrigins`（精确 origin）；每次重定向重新校验。示例 `[]` 禁止远程下载，省略字段保留旧版行为。

## 发送结果、顺序和超时

原生写操作仍为每账号单写。桥接的 `1429` 在确认尚未提交时增加：

```json
{"execution":"rejected","phase":"admission","reason":"peer_interval","retryable":true,"retry_after_ms":3000}
```

Core 在原有发送锁和新增的有界会话队列内处理这些明确拒绝，最多延期 16 次、累计等待 10 秒，并受原动作总预算限制。停止、取消、连接更换会终止延期，同会话保持顺序。`duplicate` 不允许自动重试；没有结构化确认的 1429 也不重试。

超时、已提交后断开、取消或进程退出返回/解释为 `execution: unknown`，不重发。发送摘要在提交前写入桥接数据库，普通成功去重窗口默认 60 秒，未知/未完成操作默认保留 10 分钟；保留登录冷却和自动登录暂停状态。原生 SDK 操作超时后仍持有原生写锁直到实际完成。去重是有限窗口保护；Core 的 outbox 另负责跨进程未知结果不重放，不提供跨服务的无限期 exactly-once 保证。

| 层 | 普通文本 | 媒体/上传 | 合并转发 |
| --- | --- | --- | --- |
| 桥接动作预算 | 15 秒 | 80 秒 | 110 秒 |
| 桥接排队预算 | 默认 5 秒 | 默认 5 秒 | 默认 5 秒 |
| Core | 使用连接设置 | 90 秒 | 120 秒 |

更新后的 Core 会在动作信封中发送 `timeout_ms`，留出返回余量。桥接将排队耗时计入该预算，取配置预算与剩余调用方预算的较小值，再传入 .NET。其他消费者可发送同一扩展字段；不支持该字段的原有上游可忽略它。没有发送该字段的消费者应让外层等待覆盖排队、动作预算和网络余量。

`message_id`、`file_id`、`forward_id` 分开持久化。群文件仅有 `file_id` 时可标记传输成功，但 `can_recall: false`；旧 outbox 的 `message_id` 保留兼容读取。原生私聊 `get_msg` 增加 `target_id` / `peer_id`，方便核对侧车发出的消息属于哪个会话。合并转发资源记录会话类型，读回时可推断私聊上下文。

`get_image` 只接受本账号最近 7 天登记的图片标识，最多保留 10000 项，通过原消息刷新 URL。未知文件名、路径或 URL 不作为下载输入；商店表情、合并记录图片与过期资源仍需真实客户端验收。

## 调用方授权与观测

可在配置中增加 `apiClients`，每项有独立 `id`、`token`、`botIds`、`allowActions` 和 `receiveEvents`（默认 false）。HTTP 和 WS 均应用动作、账号授权；`receiveEvents` 控制 WS 事件流。Core、视频和漫画的建议动作清单见 [契约表](qq-contract.md)。Compose 已预留相应令牌环境变量；启用配置时再注入，令牌不得复用管理或主 API 令牌。

完整分调用方示例为 `examples/configs/qq-consumers.json`；部署时复制为 `yukinobridge.native.json` 并补齐三个独立令牌。Core 示例包含可选群管插件动作，应删除未启用的授权；两个侧车的清单仍须与其真实调用核对。无需接收 QQ 事件的 HTTP 侧车将 `receiveEvents` 改为 false。

主 API 使用 `apiAllowActions`，默认 `["*"]`；`get_cookies`、`get_csrf_token`、`get_credentials` 必须逐项显式授权，通配符不会授予它们。管理调试与已授权本地插件保留各自入口。不要给侧车授予实例级的 `yukinobridge.get_runtime`、历史事件或插件管理能力。

概览新增最近事件、最近写成功、原生重启次数、QQ 内存及保护计数。审计区分结果、消息/文件/转发 ID、排队和执行耗时。`/admin/summary` 的 `metrics` 按账号/动作汇总最近最多 2000 次审计的 p50、p95、排队 p95、媒体准备 p95、SDK p95、拒绝、未知和限速次数。原生发送/上传成功时回报准备与 SDK 耗时；未测量的阶段为 null，不能当作 0。`resources` 提供 Node CPU/内存和桥接数据库占用，账号 `resources` 提供原生进程 CPU/内存。

这些是观测入口，当前没有真实 QQ 的性能对比值。用同一组样本对比 SnowLuma；尤其检查整章漫画、多个转发节点、两个群并发及一个慢上传期间的查询响应。

## 验收、备份与切换

1. 记录提交、镜像摘要、测试账号和固定样本。先完成镜像离线冒烟，再扫码、私/群收发、引用与撤回。重复验证原生子进程退出、整个服务重启、网络中断和宿主重启；复用同一会话目录与密钥。
2. 用 QQ 客户端打开小/大图片、商店表情、带缩略图视频、点歌封面→文件→语音、视频合并记录与整章漫画。下载文件核对哈希，读回转发节点检查次序。模型网页上传与原图可读分别记结果。
3. 验证主动搭话、群插件、侧车并发及一个真实新闻计划时段。保留每项 QQ 回执、耗时、失败阶段和未知结果人工核对结论。私聊戳一戳入站，以及群管理员/名片等 SDK 未提供的事件，列为明确缺口，不能计为通过。
4. 在暂停接收并结束已在途动作后，停止候选服务，复制完整 `/app/data`、运行配置与版本信息。停机复制能保持 Node 和账号 SQLite、会话一致；不要只复制运行中的单个 `.sqlite` 文件。会话密钥通过独立密钥备份保管，普通报告和发行包不包含 `.env`、`session.enc` 或数据库。
5. 将备份还原到独立 Compose 项目和新数据卷，恢复 UID/GID，注入对应版本密钥，保持 `autoLogin: false`，先做数据库/离线读取核对。真实会话恢复演练时先停止原测试实例，确保同一账号只由一个实例登录。
6. 只有 P0 和当前启用能力验收通过后，才安排正式维护窗口。记录原 SnowLuma 镜像、卷、网络、`qq-gateway` 别名及三个消费者的地址/鉴权。暂停 Core 接收并排空待发，停旧通道，候选登录正式账号并核对 QQ，统一切换三个消费者，再恢复接收。
7. 登录恢复失败、重复消息、媒体持续失败或核心能力退化时，暂停接收，停 YukinoBridge，恢复旧容器、别名及三个消费者地址/令牌。验证账号在线、Core 接收和侧车可达后恢复接收；未知发送逐条核对，禁止批量补发。

本次实际执行记录见 [validation.md](validation.md)。缺少真实账号或容器环境的项目保持待验收，不能用模拟回环结果代替。
