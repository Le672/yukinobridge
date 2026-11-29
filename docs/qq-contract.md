# Core / 视频 / 漫画 QQ 契约

清单来自本机 Yukino Core 的 `core.py`、`transport.py`、`group_admin.py`、`qq_extras.py`、`notice_plugins.py`、`emoji_collector.py` 和 `message_context.py`。两个独立侧车的部署源码未在本次工作区定位；其条目是需要用真实实例核对的接口契约。

| 调用方/用途 | 动作与关键参数 | 成功数据/事件 | 失败与验收 |
| --- | --- | --- | --- |
| 所有消费者 | `get_status`, `get_login_info` | `online: true`, `user_id` 等于测试账号 | 1503 离线拒绝；验证三方连接及 Core 接收开关 |
| Core 普通发送 | `send_private_msg(user_id,message)`, `send_group_msg(group_id,message)` | `message_id`，引用段 `reply.data.id` | 1429 明确拒绝可延期；unknown 不重发；实测文字、@、引用 |
| Core 原消息与撤回 | `get_msg(message_id)`, `delete_msg(message_id)` | 消息 `sender`、会话、`target_id/peer_id`；撤回返回 null | 未登记 ID 1404；原 SnowLuma ID 不作为新索引使用；实际 QQ 消息消失 |
| 表情与识图 | `get_image(file)`，或事件图片 `url` | 已登记图片的 `url` | 未知/过期 ID 1404；普通图、商店表情、合并图分别验收；网页模型上传单独验收 |
| Core/网页/视频 | `send_private_forward_msg` / `send_group_forward_msg`，`messages: node[]` | `message_id` + `forward_id` | 原子准备所有必需媒体；文字、封面、评论、缩略图和节点顺序保留 |
| Core 读转发 | `get_forward_msg(id 或 message_id)` | `messages` 数组；登记资源可推断私/群类型 | 一次生成一次读回；核对视频/图片可播放 |
| 点歌/导出/漫画文件 | `upload_private_file(user_id,file,name)` / `upload_group_file(group_id,file,name,folder?)` | 私聊 `message_id`；群聊 `file_id` | 群文件不可伪造为可撤回消息；下载校验字节/哈希；整章超过内嵌限制时仍走文件引用 |
| 群查询/主动搭话 | `get_group_info`, `get_group_list`, `get_group_member_info`, `get_group_member_list` | 群号、QQ、角色、名片 | 核对真实角色及用户选择，不能采用聊天正文声称的角色 |
| Core 群管 | `set_group_ban`, `set_group_whole_ban`, `set_group_kick`, `set_group_card`, `set_group_name`, `set_group_admin` | null 或正常返回 | 测试群验证权限充足/不足两种回执；unknown 后人工核对 |
| QQ 扩展 | `send_like`, `set_group_special_title(duration:-1)`, `set_msg_emoji_like`, `set_essence_msg`, `delete_essence_msg` | 正常回执；真实客户端状态改变 | 贴表情要求本账号已登记的群消息；限时头衔 1404 |
| 戳一戳 | `send_poke(group_id?,user_id)`；入站群 `notice/notify/poke` | `user_id`, `target_id`, `group_id` | 实际事件仅一次；文字→回戳按顺序。SDK 2.1.3 无私聊戳事件类型，入站私聊为未支持缺口 |
| 新闻 | 普通发送/文件/转发，按实例显式目标 | 同一计划时段仅一份 | 固定模拟时段后验收真实时段，保留 Core 去重记录 |
| 群事件 | `group_increase`, `group_decrease`, `group_recall`, `group_msg_emoji_like` | QQ/群号/消息索引，申请 flag 绑定账号 | SDK 已有映射仍需真机验收；管理员/群名片/头衔通知未完整提供 |

原生未实现动作返回 1404，不丢弃不支持的消息段。离线返回 1503。OneBot 的 `status: ok` 只说明接口回执；客户端显示和可播放性仍是媒体验收标准。

建议为 `apiClients` 使用精确动作清单。Core 的最小基础集为登录/状态、私/群发送、消息读取/撤回、图片、转发生成/读回及私/群文件上传；只在启用群管、点赞、回应、精华和头衔插件时增加相应动作。视频授予其实际使用的转发、媒体发送、状态和读回动作，漫画授予文件上传、必要发送与状态动作。三方令牌、账号集合、WS 事件订阅分别配置，禁止为方便直接复用管理令牌。

可编辑的完整示例见 `examples/configs/qq-consumers.json`。
