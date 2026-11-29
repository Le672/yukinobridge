# 实验性原生 QQ 驱动

工作区提供 `type: "qq"` 驱动：Node.js 为每个账号启动一个本地 .NET 子进程，通过有界 JSONL 标准输入/输出通信；QQ 登录和协议操作由固定版本的 `Lagrange.Core/2.1.3` 执行。不需要另行运行 OneBot 协议端，也没有新增桥接 TCP 监听端口。这是基于第三方 SDK 的接入实现，不是独立编写的 QQ 协议栈。

**目前只完成离线集成、自检和故障恢复验证，尚无真实 QQ 账号登录或收发验收。** SDK/API 映射存在不代表当前 QQ 服务端接受所有操作；兼容性、权限与风控结果需要真实环境逐项验证。0.2.0 发行运行包包含 `native/qq` 原生程序集，驱动自动优先发现该目录；使用时需 .NET 10 运行时。Dockerfile 包含 Node + .NET 原生构建，隔离部署见 [替换实施](snowluma-migration.md)。

## 从源码启动

需要 Node.js 24.2+ 和能够构建 `net10.0` 的 .NET SDK。构建后的原生组件需要 .NET 10 运行时。

在仓库根目录执行：

```powershell
npm.cmd ci
dotnet restore native/YukinoBridge.QQ/YukinoBridge.QQ.csproj --locked-mode
npm.cmd run native:build
npm.cmd run native:test
npm.cmd run build
Copy-Item examples/configs/qq.json yukinobridge.json
```

将 `yukinobridge.json` 的 `selfId` 替换为自己的测试 QQ 号。设置令牌和会话加密密钥：

```powershell
$env:YUKINOBRIDGE_API_TOKEN = node -e "console.log(require('node:crypto').randomBytes(24).toString('hex'))"
$env:YUKINOBRIDGE_ADMIN_TOKEN = node -e "console.log(require('node:crypto').randomBytes(24).toString('hex'))"
$env:YUKINOBRIDGE_SESSION_KEY = node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
npm.cmd start -- --config yukinobridge.json
```

**会话密钥只在首次部署时生成，并通过自己的密钥管理方式保存和重新注入。** 重启后必须使用相同密钥，重新生成将无法解密已有会话；程序不会把该密钥写入配置。macOS/Linux 使用 `npm` 和对应 shell 的环境变量设置语法。

打开 `http://127.0.0.1:5700`，使用管理令牌进入“QQ 登录”，选择账号并点击“扫码登录”。默认 `autoLogin: false`，启动桥接进程不会主动连接 QQ。`autoLogin: true` 会在未暂停、未处于登录冷却时让 SDK 尝试登录，包括使用可用的已有会话。

扫码账号必须与 `selfId` 一致；不一致时驱动拒绝发布该账号的消息，需重启驱动后重试。出现滑块、短信或设备验证时，控制台会展示相应输入或链接。验证输入只走管理接口，不进入动作审计或事件持久化。

## 配置

完整示例见 `examples/configs/qq.json`。路径相对于启动进程的当前工作目录；未指定的原生组件路径相对于项目安装目录。

| 字段 | 默认值 | 用途 |
| --- | --- | --- |
| `assemblyPath` | 优先 `native/qq/YukinoBridge.QQ.dll`，否则源码构建目录 | 可指定已构建程序集的位置及其配套依赖 |
| `dataDirectory` | `./data/accounts` | 账号数据的父目录；实际目录追加 `id` |
| `sessionKeyEnv` | `YUKINOBRIDGE_SESSION_KEY` | 保存随机 32 字节 Base64 密钥的环境变量名 |
| `autoLogin` | `false` | 是否在启动或驱动恢复后主动尝试登录 |
| `mediaRoots` | `["./data/media"]` | 允许读取本地媒体的目录；可设为空数组 |
| `maxMediaBytes` | `67108864` | 单份媒体最大字节数，允许 1 KiB 至 512 MiB |
| `maxActionMediaBytes` | `268435456` | 一条消息或转发内媒体合计上限，最多 1 GiB |
| `mediaUrlOrigins` | 未设置 | 精确 HTTP(S) origin 清单，每次重定向检查；空数组禁止远程下载 |
| `reconnectMs` | `5000` | 桥接恢复退避的初始间隔，允许 1 至 60 秒；连续失败逐次翻倍，最多 60 秒 |
| `protection` | 见下表 | 原生账号的写操作和登录保护；可只填写需要调整的子字段 |

每个账号目录保存加密的 `session.enc`、账号独占锁和消息/申请索引数据库。会话使用 AES-256-GCM，并绑定 `selfId`；消息索引不加密，备份与访问控制需要覆盖整个账号目录。不同进程不能同时占用同一账号目录。

本地媒体读取会解析符号链接并检查 `mediaRoots` 边界。还可使用 HTTP(S) URL 或 `base64://`，均受媒体大小限制。JSONL 单帧上限为 `min(maxBodyBytes, 2 MiB)`，所以大媒体应使用受允许的文件路径或 URL，不能按 `maxMediaBytes` 的大小直接塞进 Base64 请求。

## 写操作与登录保护

保护应用于原生驱动入口，覆盖 API、插件和 Webhook 快速操作。发送、上传、群管理、申请处理、点赞与戳一戳等写操作每账号最多同时执行一个；查询操作可继续执行。未登录或正在验证时，除状态、版本和媒体能力查询外，已实现的动作返回 `1503`。

| `protection` 子字段 | 默认值 | 含义 |
| --- | --- | --- |
| `actionIntervalMs` | `1000` | 同一账号相邻写操作的最小提交间隔 |
| `peerIntervalMs` | `3000` | 可识别到同一群/私聊会话的写操作最小提交间隔 |
| `maxActionsPerMinute` | `30` | 账号滚动 60 秒内最多提交的写操作数量 |
| `duplicateWindowMs` | `60000` | 重复写操作拦截窗口；消息会合并标准发送动作别名并规范化 CQ 格式 |
| `failureCooldownMs` | `30000` | 写操作失败或结果未知后的账号冷却时间 |
| `loginCooldownMs` | `60000` | 登录尝试的最小间隔，包含手动登录和桥接恢复时的自动登录 |
| `uncertainWindowMs` | `600000` | 结果未知或进程中断后的摘要保留期 |

超出保护限制返回 `1429`、结构化 `execution/retryable/retry_after_ms/reason`，桥接不新增补交队列。明确的参数/不支持错误会释放重复操作预留；超时、取消、协议失败等结果不确定的情况会保留重复保护并进入冷却。Core 仅在确认尚未执行时有限延期。窗口中仅保留摘要、会话标识与时间，不额外保存消息正文；保护记录有容量上限，满额时拒绝新写操作。

保护状态可在 `/admin/summary` 的账号 `protection` 字段查看：`blocked`、`inFlight`、`cooldownRemainingMs`、`loginCooldownRemainingMs`、`autoLoginPaused`，以及接受/成功/拒绝/未知/重复拦截计数。保护摘要、间隔、登录冷却和自动登录暂停保存在桥接 SQLite，跨子进程及整个 Node 重启保留；计数为当前 Node 实例的统计。未完成写操作在恢复时按未知结果处理。

SDK 的 `AutoReLogin` 已关闭，普通传输断连仍保留 `AutoReconnect`。验证码、短信、设备验证、失败、错号、过期、主动退出或会话被下线后暂停自动登录；需要处理验证或明确重新发起登录。冷却中跳过的自动登录不会排队补试。账号已在线时重复点击登录只返回状态；正在登录或验证时拒绝新开登录流程。

这些数值是项目默认的流量保护配置，不是 QQ 官方阈值，也不构成不被识别或不触发限制的保证。

## 能力与失败语义

调用 `yukinobridge.get_capabilities` 获取当前程序集返回的 `implementedActions` 和 `outgoingSegments`。原生账号返回 `passthrough: false`、`backend: "Lagrange.Core/2.1.3"` 和 `realAccountVerified: false`；标准动作目录不是已实现清单。

现有映射包括登录信息、消息发送/获取/撤回/历史、合并转发、好友与群信息、部分群管理、戳一戳/回应/精华、群文件与私聊文件、申请处理和部分凭据操作。当前出站消息段为 `text`、`at`、`reply`、`image`、`record`、`video`、`json`、`forward`、`node`；其他消息段会失败，不静默丢弃。

新增 `get_image(file)` 仅查询本账号登记的图片及原消息刷新后的 URL。私聊转发资源保存上下文用于 `get_forward_msg` 读回。详见 [调用契约及事件缺口](qq-contract.md)。凭据读取动作在主 API 的 `*` 授权中默认排除，需逐项授权或从管理入口调用。

不支持的动作返回 `1404`；已实现但要求登录的动作在离线时返回 `1503`。部分动作也有明确限制，例如解散群、限时群头衔、好友申请附带备注尚未实现。不要把 SDK 映射理解为所有参数组合均已支持。

桥接进程故障后会从 `reconnectMs` 开始指数退避重新启动，最多间隔 60 秒；连续初始化失败仍会继续恢复，关闭运行时后停止恢复。桥接进程稳定运行至少 60 秒后再次退出会重置退避。QQ 普通传输断连的重连交给 SDK，需要重新认证的下线则显示 `login_required`。恢复不会重放已提交动作；超时或取消意味着结果可能未知，发送和群管理等写操作不能自动重试。

好友申请 flag 按账号保存，完成后失效；同一用户的新申请使用新 flag，旧 flag 不会重新启用。群申请 flag 也绑定账号，并校验申请类型。退出 QQ 登录不会删除本地加密会话文件。

## 验证范围

```powershell
npm.cmd run native:build
npm.cmd run native:test
npm.cmd run verify
```

`.NET --self-test` 覆盖会话加密/篡改拒绝、账号锁、消息索引、申请 flag、媒体边界与协议编码。Node.js 测试覆盖写操作并发/节流、滚动窗口、重复提交、失败冷却、保护记录容量、登录冷却及模拟 IPC 状态切换；另有真实 .NET 桥接进程的离线启动、管理鉴权、重启和连续初始化故障恢复。未构建程序集时，依赖真实原生进程的测试会跳过；因此单独通过 `npm run verify` 不能替代前两步。

真实账号扫码、会话恢复、消息/媒体/群操作与具体服务端版本的验收仍待执行，记录见 `docs/validation.md`。
