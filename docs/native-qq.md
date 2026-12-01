# 实验性原生 QQ 驱动

工作区提供 `type: "qq"` 驱动：Node.js 为每个账号启动一个本地 .NET 子进程，通过有界 JSONL 标准输入/输出通信；QQ 登录和协议操作由固定版本的 `Lagrange.Core/2.1.3` 执行。不需要另行运行 OneBot 协议端，也没有新增桥接 TCP 监听端口。这是基于第三方 SDK 的接入实现，不是独立编写的 QQ 协议栈。

**目前只完成离线集成、自检和故障恢复验证，尚无真实 QQ 账号登录或收发验收。** SDK/API 映射存在不代表当前 QQ 服务端接受所有操作；兼容性、权限与风控结果需要真实环境逐项验证。0.2.3 发行运行包包含 `native/qq` 原生程序集，驱动自动优先发现该目录；使用时需 .NET 10 运行时。Dockerfile 包含 Node + .NET 原生构建，隔离部署见 [替换实施](snowluma-migration.md)。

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

## 签名服务配置

原生登录需要与 SDK Linux 协议匹配的签名服务。当前固定 SDK 的 Linux 应用版本为 `3.2.26-46494`、`AppClientVersion = 46494`。`signServerProtocol` 明确选择 `legacy` 或 `lagrange-v2`，默认保留 `legacy`。新版使用 [Lagrange V2 签名 API](https://acidify.ntqqrev.org/docs/yogurt/signing#pc-签名lagrange-v2) 的请求和响应字段，并要求服务授权绑定当前 `selfId`。

在 QQ 账号配置对象内增加以下字段；URL 由自己掌控或明确信任的兼容服务提供：

```json
{
  "signServerUrl": "env:YUKINOBRIDGE_SIGN_SERVER_URL",
  "signServerProtocol": "lagrange-v2",
  "signServerTokenEnv": "YUKINOBRIDGE_SIGN_SERVER_TOKEN",
  "signServerTimeoutMs": 10000
}
```

如果使用 Lagrange 服务，将 URL 设为 `https://sign.lagrangecore.org/api/sign/sec-sign`，并按[服务方指南](https://github.com/LagrangeDev/SignApiGuide)获取令牌及绑定测试 QQ。通过私有环境注入 URL 和令牌。签名服务会接收待签包、QQ 号和 SDK 设备标识，请使用明确信任的 HTTPS 服务。令牌只通过子进程环境和 `Authorization` 头传递，不能复用会话加密密钥。V2 在启动时检查 URL 和令牌是否配置，在发送请求前核对账号，并且不回退至其他签名端点。无鉴权的自有旧版服务可用 `legacy` 并省略 `signServerTokenEnv`。

不填 URL 时仍使用 SDK 原来的 `https://sign.lagrangecore.org/api/sign/46494`。2026-12-01 本机对该地址的 GET 和模拟 POST 均得到 HTTP 404，因此**不能把默认地址当作已可用的服务**。此观察未登录 QQ，也不是 QQ 返回的拒绝码。桥接不会自行换到未知第三方签名服务。

从 0.2.2 起，HTTP 失败、重定向、超时、无效 JSON、空/非十六进制签名、服务返回失败和超过 64 KiB 的响应都会拒绝本次签名，不向 SDK 返回可继续发包的空签名。不会跟随重定向或自动重试。登录中的失败会取消本次登录、清除二维码并暂停自动登录；管理诊断为 `stage: "signing_error"`、`source: "signer"`，`code` 为已收到的 HTTP 状态码或 `null`。HTTP 200 也可能因为签名内容无效而失败；服务响应原文和凭据不会进入诊断。在线动作中的签名失败保留现有未知结果语义，不自动重放。

## 登录诊断与对照复测

“QQ 登录”页显示当前阶段、本轮最后一个有效失败和事件时间线；“复制脱敏诊断”可导出本轮记录。管理接口 `GET /admin/bots/<id>/auth` 的 `diagnostics` 提供相同信息，必须使用管理令牌。普通 OneBot 令牌不能读取，认证记录不会进入消息事件、动作审计、通用日志或数据库。

每次明确发起登录生成独立的 12 位 `attemptId`。诊断仅在内存保留最近一次尝试的最多 64 条事件，最后有效失败单独保留；30 分钟没有新事件后到期。原生子进程重启仍可查看 Node 保存的记录，整个 Node 重启后清空。轮询重复状态合并，新的尝试清除旧失败。字段包括阶段、来源、时间、耗时、SDK/桥接版本、操作系统、构建提交和公开状态码；无法取得的提交、状态码及异常类型为 `null`。从 Git 源码构建时使用程序集提交信息，Docker 构建可用 `--build-arg BUILD_COMMIT=<40位提交>` 注入，CI 已传入当前提交。

| 阶段 | 证据与含义 |
| --- | --- |
| `connecting` / `qr_pending` | 登录开始 / SDK 已生成二维码或仍等待扫码 |
| `confirmation_pending` / `authenticating` | SDK 报告等待手机确认 / 已确认并继续登录 |
| `login_rejected` | `BotLoginEvent` 明确返回失败；`code` 为该事件公开的数字码 |
| `timeout` | SDK 报告二维码过期；扫码查询码 `17` 不是登录拒绝码 |
| `sdk_error` | 桥接捕获 SDK 调用或登录事件处理异常，只保留异常类型 |
| `signing_error` | 签名服务不可用或响应无效；`source: signer` 的 `code` 是 HTTP 状态码，与 QQ 登录拒绝码区分 |
| `unknown` | SDK 返回未识别状态、登录未成功且未提供原因、认证期间离线或原生进程退出；不推断腾讯拒绝原因 |
| `online` / `wrong_account` / `canceled` | 已登录且身份匹配 / 扫错账号 / 已取消 |

验证码、设备验证、短信阶段按 SDK 事件单独记录。`source` 区分扫码查询、登录结果、离线事件和进程中断，来自不同事件的 `code` 不能混用；进程退出不编造 SDK 状态码。明确的登录拒绝或错号信息优先保留，不会被后续过期、离线、SDK 异常或笼统失败覆盖；没有明确拒绝时，异常优先于过期与未知原因。界面失效二维码会移除，确认完成、退出、重启、状态查询失败时也会清除旧图片。认证期间进程退出或管理员重启会暂停自动登录并记录中断，需管理员处理后重新发起。

原生子进程只将桥接自己的结构化事件写入专用标准错误行，Node 按字段清单校验并限制为每行 4 KiB；其他 SDK 输出和超长行直接丢弃。二维码内容、验证链接、票据、设备信息、会话与异常原文不进入诊断，继续通过已有受保护认证流程处理。

真实复测使用独立候选环境和测试账号，按以下顺序留下证据：

1. 在同一 VPS 用官方 QQ 客户端登录该测试号，记录客户端版本、时间及身份核对结果，然后退出客户端。
2. 在候选版发起一次登录，扫码前后查看阶段，记录手机的原始提示，并在 30 分钟内复制脱敏诊断。只出现 `timeout` 时同时记录“手机提示”和“SDK 未返回明确登录拒绝码”，不要将提示推导成数字拒绝码。
3. 若可复现桥接缺陷，修复后重试；若上游发布明确相关修复，锁定该版本后再验证登录、同身份重启恢复、私/群收发和图片文件。只有官方成功、原生失败的结果时，保持实验性状态，不接管正式账号。入站私聊戳一戳等既有缺口仍须单独核对。

## 配置

完整示例见 `examples/configs/qq.json`。路径相对于启动进程的当前工作目录；未指定的原生组件路径相对于项目安装目录。

| 字段 | 默认值 | 用途 |
| --- | --- | --- |
| `assemblyPath` | 优先 `native/qq/YukinoBridge.QQ.dll`，否则源码构建目录 | 可指定已构建程序集的位置及其配套依赖 |
| `dataDirectory` | `./data/accounts` | 账号数据的父目录；实际目录追加 `id` |
| `sessionKeyEnv` | `YUKINOBRIDGE_SESSION_KEY` | 保存随机 32 字节 Base64 密钥的环境变量名 |
| `signServerUrl` | SDK 原有 Linux 签名地址 | 完整的兼容签名 POST URL；默认地址未保证可用，见上文 |
| `signServerProtocol` | `legacy` | `legacy` 或 `lagrange-v2`，后者需要显式 URL 和绑定令牌 |
| `signServerTokenEnv` | 未设置 | 可选签名服务 Bearer 令牌环境变量；要求显式 URL，不能复用会话密钥变量 |
| `signServerTimeoutMs` | `10000` | 签名请求及响应读取共用的超时，允许 1 至 60 秒 |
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

`.NET --self-test` 覆盖会话加密/篡改拒绝、账号锁、消息索引、申请 flag、媒体边界、协议编码及登录阶段/失败保留；签名专项覆盖 SDK 原始签名命令集合、请求/响应契约、HTTP 404/503、重定向、超时、空/无效签名、响应大小、脱敏及真实回环 HTTP 的禁止重定向。Node.js 测试覆盖签名配置/子进程环境变量隔离、写操作并发/节流、滚动窗口、重复提交、失败冷却、保护记录容量、登录冷却、诊断脱敏/容量/到期、标准错误分片与超长行、认证管理鉴权和失败后不重复自动登录；另有真实 .NET 桥接进程的离线启动、管理鉴权、重启和连续初始化故障恢复。未构建程序集时，依赖真实原生进程的测试会跳过；因此单独通过 `npm run verify` 不能替代前两步。容器 CI 在只读文件系统、非 root、丢弃全部 capability 和禁止提权的条件下验证普通权限 `ping`、原生子进程及管理员就绪探测；离线账号应报告未就绪。

真实账号扫码、会话恢复、消息/媒体/群操作与具体服务端版本的验收仍待执行，记录见 `docs/validation.md`。
