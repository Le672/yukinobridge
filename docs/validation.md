# 当前验证记录

## 2026-11-29 · SnowLuma 替换改造

工作区基线 `00f13cfcafd291689da98816224817e864d5abeb`；Windows、Node 26.13.1（另用 Node 24.22.3 复核）、.NET SDK 11 / 目标 net10.0。Core 使用独立临时 Python 3.14 环境，按现有 `requirements.txt` 安装依赖，保留了 Core 工作区原有未提交改动。

| 本轮检查 | 实际结果 |
| --- | --- |
| 锁定还原、原生构建与自检 | 通过，构建零警告零错误；新增图片标识边界、私聊会话字段、转发上下文持久化、媒体来源和总量限制自检 |
| `npm run verify` | 类型检查、76 项测试、构建及编译产物冒烟通过；没有跳过原生离线进程测试 |
| Node 24.22.3 | 完整 76 项测试通过；初次复核发现人工重试 Webhook 没有即时唤醒投递器，现已由 Runtime 重试入口唤醒并通过复测 |
| GitHub Actions [CI #46252796601](https://github.com/Le672/yukinobridge/actions/runs/46252796601) | Windows/Linux × Node 24/26 共 4 组全通过；Linux/amd64 Docker build、read-only 非 root 容器原生离线 smoke 通过 |
| 原生发行冒烟 | 打包路径程序集发现、SDK 版本、真实 .NET 离线 IPC、SQLite 和进程重启通过；未尝试 QQ 登录 |
| Core 补丁 | 10 个桥接适配文件；临时基线 apply、输出内容、当前 Core 反向 apply 检查通过；明确排除 Core 的无关测试改动 |
| 原生 publish | framework-dependent 发布成功，发布目录自检通过；确认 `runtimes/linux-x64/native/libe_sqlite3.so` 存在；自检运行宿主是 Windows，不是 Linux |
| 镜像基础标签 | MCR 的 `dotnet/sdk:10.0-noble` 与 `dotnet/runtime:10.0-noble` manifest HEAD 均返回 200；这不代表镜像构建通过 |
| Core 专项 | 媒体、传输、SQLite、Core、富输出、原生插件、QQ 扩展、视频链接共 119 项通过；引用回复发现模式 6 项通过；网页快照发现模式 45 项通过（包含导入的 Core 用例，不应直接相加当作唯一用例数） |
| 实际 Core 客户端跨项目联调 | `node scripts/core-contract.mjs <Core目录> <Python路径>` 通过：真实本机 HTTP/WS、Bearer、私/群事件、引用、查消息/撤回、大图与视频/缩略图哈希、转发读回、群文件分类回执、三步顺序、unknown 不重发；QQ 边界为模拟实现 |
| 控制台 | 实际原生离线账号与 mock 并存，管理登录、最近活动/原生内存字段及审计文件 ID/排队耗时展示通过；当前桌面视口无页面/账号卡横向溢出。本轮没有重新执行移动视口矩阵 |
| JavaScript / diff | 前端、新脚本语法检查与两个项目相关文件 `git diff --check` 通过；Core 旧 CRLF 文件有 Git 规范化提示 |

扩大检查时发现 Core 既有 `test_recall_requires_message_in_current_group` 按旧群管理员权限期待撤回，与本轮开始时已有的“仅配置主人撤回机器人消息”规则不符。该测试现已使用主人和机器人发送者验证会话边界，并增加非主人不产生动作的断言，没有改动撤回权限。最初按包名运行引用/快照测试还遇到其既有顶层 `test_core` 导入方式，随后使用仓库发现模式运行并通过。

尚未执行：本地 Docker 镜像 build/run、独立 Linux 宿主的候选环境完整部署、真实 QQ 扫码与会话恢复、真实媒体播放/下载、两个独立侧车联调、真实新闻时段、备份恢复演练及正式切换。当前环境没有 Docker，也没有本轮可用的独立测试 QQ 与侧车运行环境；容器构建及离线冒烟已由上述 Linux CI 执行通过。

实施入口：[snowluma-migration.md](snowluma-migration.md)；实际调用与缺口：[qq-contract.md](qq-contract.md)。以下为此前基线记录。

## 2026-11-27 · 基线

记录日期：2026-11-27。工作区：Windows，Node.js 26.13.1，npm 11.20.0；原生构建使用 .NET SDK 11.0.100，目标 `net10.0`，运行时 10.0.15。

## 已执行并通过

- `npm run verify`：严格 TypeScript 检查、**66 项自动化测试全部通过且无跳过**、生产构建、编译产物冒烟测试通过。
- `npm run native:build` / `npm run native:test`：原生程序集构建零警告、零错误，自检通过；覆盖加密会话、篡改拒绝、账号独占、持久化索引、申请 flag 更新失效、媒体边界及协议编码。
- 编译产物冒烟：启动 `dist/server.js`，HTTP 登录信息和对象 echo，加载真实示例插件及 `dist/sdk.js`，签到和重复签到回复。
- `node --check web/app.js`：前端 JavaScript 语法检查。
- YukinoBridge 更名验证：新包名自引用、CLI 帮助、原生组件新路径的锁定还原/构建/自检及全部 66 项测试通过；登录页四档宽度和登录后 8 个页面 × 4 档宽度检查通过，名称不超出容器、不遮挡控件、无横向溢出。更名迁移见 [renaming.md](renaming.md)。
- 简约控制台：320 / 390 / 768 / 1440 px 四档视口、8 个页面共 32 项布局检查通过，无页面横向溢出；动作提交、模拟消息和退出登录通过浏览器验证，未捕获 JavaScript 异常。
- `npm audit --omit=dev`：核对时生产依赖报告 **0 个已知漏洞**，仅代表该次 registry 审计结果。
- [GitHub Actions CI](https://github.com/Le672/yukinobridge/actions/runs/45936608015)：初始提交 `4215e11` 的 Windows/Linux、Node 24/26 四组检查均成功。
- 内置浏览器：管理令牌登录；模拟 `/ping`；SSE 实时展示 `message` / `message_sent`；确认在线回复；执行 `get_login_info` 并展示 QQ 号和 `echo: "console"`；插件停用和重新启用。浏览器当前文档的 JavaScript error 日志为空，调试页面无横向溢出。

浏览器发现并修正过异步表单封装延迟 `preventDefault()` 的问题；已有独立回归测试。账号下拉选项及插件卡片仅在数据变化时替换，避免定时刷新中断控件交互。

## 自动化覆盖范围

| 范围 | 证据 |
| --- | --- |
| 上游/下游 WS、反向 WS、HTTP、自定义驱动 | 真实本机 socket 和模拟 OneBot 端，非 stub 掉网络 |
| token、HMAC、身份伪造、同源、载荷大小 | 正常与拒绝路径 |
| 不透明 echo、未知扩展、附加字段、无效请求 | 参数和响应断言 |
| 队列容量、FIFO、取消、超时、不重复发送、重连 | 受控超时和断连接测试 |
| SQLite 事件、KV、游标、账号隔离、outbox | 落盘重开、事务回滚、版本拒绝、重试/死信恢复 |
| 插件授权、命令权限、故障、超时、热重载 | 失败插件不阻止后续处理，更新失败回滚旧定义 |
| Webhook 快速回复、SSE、管理路由 | 本机 HTTP 集成测试 |
| 原生 QQ IPC 与管理登录边界 | 真实 .NET 进程离线启动、状态、鉴权、echo、重启、未登录/未实现错误；并发与乱序帧、UTF-8、大小限制、超时/取消 |
| 原生桥接故障恢复 | 在真实进程集成中注入连续两次初始化失败，确认继续恢复且可再次查询离线状态；没有连接真实 QQ |
| 原生写操作/登录保护 | 账号单写并发、账号/会话间隔、滚动分钟配额、消息别名/CQ 规范化去重、失败冷却、摘要容量及登录冷却；模拟 IPC 验证请求被拦截且桥接重启保留保护状态 |

## 尚未执行的验收

- 真实 QQ 账号与具体 QQ 客户端/协议端版本的收发、媒体、文件、群管理及申请处理。
- 实际 LLBot / NapCat / SnowLuma 与 NoneBot / Koishi 部署的互通矩阵。
- Docker 镜像构建和容器联调；macOS 环境执行。
- 长时间在线、压力、容量、资源泄漏、混沌故障和第三方安全审计。
- OneBot 12、原生 QQ 的真实登录/会话恢复与逐项动作验收、多实例分布式部署和不可信插件隔离。

不要将本机模拟测试推导为全面 QQ 兼容、性能优越或可直接替代所有协议端的结论。
