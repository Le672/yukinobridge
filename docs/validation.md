# 当前验证记录

记录日期：2026-11-27。工作区：Windows，Node.js 26.13.1，npm 11.20.0。

## 已执行并通过

- `npm run verify`：严格 TypeScript 检查、**46 项自动化测试全部通过**、生产构建、编译产物冒烟测试通过。
- 编译产物冒烟：启动 `dist/server.js`，HTTP 登录信息和对象 echo，加载真实示例插件及 `dist/sdk.js`，签到和重复签到回复。
- `node --check web/app.js`：前端 JavaScript 语法检查。
- `npm audit --omit=dev`：核对时生产依赖报告 **0 个已知漏洞**，仅代表该次 registry 审计结果。
- 内置浏览器：管理令牌登录；模拟 `/ping`；SSE 实时展示 `message` / `message_sent`；看到 `pong · 星桥在线`；执行 `get_login_info` 并展示 QQ 号和 `echo: "console"`；插件停用和重新启用。浏览器当前文档的 JavaScript error 日志为空，调试页面无横向溢出。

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

## 尚未执行的验收

- 真实 QQ 账号与具体 QQ 客户端/协议端版本的收发、媒体、文件、群管理及申请处理。
- 实际 LLBot / NapCat / SnowLuma 与 NoneBot / Koishi 部署的互通矩阵。
- Linux / Node 24 环境执行、远端 GitHub Actions、Docker 镜像构建和容器联调。
- 长时间在线、压力、容量、资源泄漏、混沌故障和第三方安全审计。
- OneBot 12、一致的原生登录实现、多实例分布式部署和不可信插件隔离。

不要将本机模拟测试推导为全面 QQ 兼容、性能优越或可直接替代所有协议端的结论。
