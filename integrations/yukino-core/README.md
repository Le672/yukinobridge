# Yukino Core 适配补丁 · YukinoBridge 0.2.0

`adapter.patch` 只包含本轮桥接适配：大媒体共享引用、限速延期、超时预算、分类回执及相应用例。它保留 Core 原有的人格、插件、模型与数据库行为。`manifest.json` 记录对应 Core 提交、文件摘要及工作区上下文。

在 Core 的独立备份/测试副本根目录运行，路径改为实际解压位置：

```sh
git apply --check /path/to/yukino-core/adapter.patch
git apply /path/to/yukino-core/adapter.patch
```

检查失败时停止并核对版本和上下文，不要强制覆盖或丢弃现有改动。此次 Core 评估基于带有先前未提交改动的工作区；特别是 `core.py`、`tests/test_core.py` 的上下文可能与其公开提交不同。补丁没有包含那些先前改动，也没有发布整个 Core 仓库。不要将本补丁视为任意版本 Core 的自动升级器。

需要先运行 Core 的相关测试，再设置：

```text
YUKINO_BRIDGE_MEDIA_DIRECTORY=/media/core
YUKINO_BRIDGE_MEDIA_PATH=/media/core
```

Core 以可写方式挂载独占的媒体目录；桥接同路径只读挂载并加入 `mediaRoots`。具体权限、配额、保留期、超时和真实验收要求见桥接包中的 `docs/snowluma-migration.md` 及补丁新增的 `docs/YUKINOBRIDGE.md`。

补丁可单独从发行附件 `yukinobridge-0.2.0-yukinocore-adapter.zip` 下载，也包含于桥接源码和运行包的 `integrations/yukino-core` 目录。
