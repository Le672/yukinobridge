# 更名迁移说明

项目名称为 **YukinoBridge**，包名与 GitHub 仓库名为 `yukinobridge`。GitHub 仓库为 `Le672/yukinobridge`。

已有部署升级时，先停止旧进程并备份配置与 `data/`，然后调整以下名称：

| 范围 | 旧名称 | 新名称 |
| --- | --- | --- |
| 默认配置文件 | `starbridge.json` | `yukinobridge.json` |
| 示例配置文件 | `starbridge.example.json` | `yukinobridge.example.json` |
| npm 包与子路径导入 | `starbridge`、`starbridge/server` 等 | `yukinobridge`、`yukinobridge/server` 等 |
| 服务端导出类 | `StarbridgeServer` | `YukinoBridgeServer` |
| 环境变量前缀 | `STARBRIDGE_` | `YUKINOBRIDGE_` |
| 本地扩展动作前缀 | `starbridge.` | `yukinobridge.` |
| Webhook 投递标识头 | `X-Starbridge-Delivery`、`X-Starbridge-Event-ID` | `X-YukinoBridge-Delivery`、`X-YukinoBridge-Event-ID` |
| WS 心跳连接状态字段 | `starbridge_transport_connected` | `yukinobridge_transport_connected` |
| 默认数据库 | `./data/starbridge.sqlite` | `./data/yukinobridge.sqlite` |
| 原生组件 | `native/Starbridge.QQ/Starbridge.QQ.csproj` | `native/YukinoBridge.QQ/YukinoBridge.QQ.csproj` |

旧接口和环境变量名称不自动别名兼容。同步更新调用方、Webhook 消费方以及配置中的 `env:` 引用；`sessionKeyEnv` 如显式配置，也需要与实际环境变量名一致。原生组件请重新执行 `npm run native:build`，不与旧版程序集混用。

**更名不需要重新生成任何令牌或会话加密密钥。** 将原密钥原值放入新的环境变量；更换密钥会导致已有加密会话无法解密。账号目录和会话文件名不变，项目不会自动迁移或删除已有数据库。

若需要继续使用旧数据库，在新配置中显式设置 `"database": "./data/starbridge.sqlite"`；如不设置，将使用新的默认数据库路径。演示模式继续使用 `./data/demo.sqlite`。

Docker Compose 的服务与卷键名改为 `yukinobridge`、`yukinobridge-data`。已有部署需要让新卷键指向原卷，避免启动空数据库：

```yaml
volumes:
  yukinobridge-data:
    external: true
    name: <原有实际卷名>
```

将占位符替换为原卷名，并使用原 Compose 项目名启动。旧的本地配置文件仍被 Git 与 Docker 忽略，避免迁移时将凭据纳入源码或镜像。已有发行附件保留发布时的名称；后续打包产物使用 `yukinobridge-<version>-...`。
