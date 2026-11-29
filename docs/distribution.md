# 运行发行包

后续发行包使用 `yukinobridge-0.1.0-runtime.zip`（Windows 推荐）或 `yukinobridge-0.1.0-runtime.tar.gz`（Linux/macOS 推荐），解压后在 `yukinobridge-0.1.0` 目录中启动。已有发行附件保留发布时的名称。

运行包已包含编译好的代码、Web 控制台和生产依赖，**不需要 npm install 或编译**。仍需安装 Node.js **24.2+**，推荐 Node 24 LTS；压缩包不含 Node.js。本次发行包在 Windows 上制作并完成解压运行验证，源码 CI 已在 Windows/Linux、Node 24/26 通过，尚未在 macOS 上实测。

## 本地演示

```sh
node dist/cli.js --demo
```

打开 `http://127.0.0.1:5700`，用终端显示的管理令牌登录。发送演示消息 `/ping` 查看回复。演示模式不登录 QQ，不向真实 QQ 发消息。也可执行 `npm run demo`；Windows 如受 PowerShell 脚本策略限制，使用 `npm.cmd run demo`。

## 连接自己的 OneBot 协议端

1. 复制 `yukinobridge.example.json` 为 `yukinobridge.json`，修改 `selfId`、上游地址等参数。
2. 设置环境变量 `YUKINOBRIDGE_API_TOKEN`、`YUKINOBRIDGE_ADMIN_TOKEN`、`QQ_UPSTREAM_TOKEN`，与配置及已有协议端保持一致。管理/API 令牌至少 16 字符且两者不同。
3. 启动：

```sh
node dist/cli.js --config yukinobridge.json
```

详细配置见 `README.md`、`docs/api.md` 和 `examples/configs/`。运行包没有 TypeScript 开发工具；修改框架源码或执行完整测试请下载源码包。

## 自检与完整性

在解压后的目录执行：

```sh
node scripts/smoke.mjs
```

自检会使用本机随机端口和内存数据库，验证 HTTP、插件 SDK 与签到示例，不会连接真实 QQ。

发行页的 `SHA256SUMS.txt` 列出运行包、源码包和 `release-manifest.json` 的 SHA-256。Windows 可用 `Get-FileHash <文件> -Algorithm SHA256`；Linux 可用 `sha256sum -c SHA256SUMS.txt`（需同时下载清单中所有文件）；macOS 可用 `shasum -a 256 <文件>`。校验和用于检查下载完整性，未提供发行签名。

## 当前范围

本次为 `v0.1.0` 首个预发行版本。真实 QQ 登录、媒体上传和群管理依赖已有 OneBot 协议端；尚未完成真实账号验收，也未达到与 LLBot / NapCat / SnowLuma 全面平齐。插件和自定义驱动是可信本地代码，共享宿主进程。

仓库为私有时，发行页面和附件也需要仓库访问权限。
