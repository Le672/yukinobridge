# 自定义驱动

用于实现自己的 QQ 接入或接入另一个 SDK。这里定义扩展契约，不包含真正的 QQ 登录实现。

配置账号：

```json
{
  "id": "native", "selfId": 123456789, "type": "custom",
  "module": "./my-driver.mjs", "options": {}
}
```

模块需导出 `createDriver(config, hooks)`，返回下面接口的对象，也可以返回 Promise。参考 `src/drivers/types.ts` 与 `src/drivers/module.ts`，SDK 导出了 `Driver`、`DriverHooks`、`CustomDriverConfig` 和 `DriverFactory` 类型。

```typescript
interface Driver {
  readonly id: string;       // 必须等于 config.id
  readonly selfId: number;   // 必须等于 config.selfId
  start(): Promise<void>;
  stop(): Promise<void>;
  call(request: ActionRequest, signal?: AbortSignal): Promise<ActionResponse>;
  status(): { connected: boolean; kind: string; pending: number; lastError?: string };
}
```

驱动收到标准 OneBot 事件后调用 `hooks.onEvent(event)`；状态变化调用 `hooks.onState()`；可恢复错误调用 `hooks.onError(error)`。不要把登录凭据放到事件、状态和错误字符串中。

`start()` 应在驱动完成初始化后返回，不要等待整个连接生命周期结束。网络重连由驱动负责。`call()` 必须遵守 AbortSignal，并确保等待超时不会反复重发一个变更动作；框架会施加等待预算，但不能取消不配合信号的任意外部副作用。`stop()` 应释放连接、timer、订阅和在途 Promise。

自定义驱动是本地可信代码，拥有 Node.js 权限。接口加载器不会解决 QQ 的认证、加密、媒体上传、客户端版本差异或许可证问题。上述能力必须在真实实现中自行完成并验证。
