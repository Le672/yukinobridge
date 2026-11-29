import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import type { BotConfig } from '../config.js';
import { BotError } from '../protocol.js';
import type { ActionRequest, ActionResponse } from '../protocol.js';
import type { Driver, DriverHooks, DriverStatus } from './types.js';

export type CustomDriverConfig = Extract<BotConfig, { type: 'custom' }>;
export type DriverFactory = (config: CustomDriverConfig, hooks: DriverHooks) => Driver | Promise<Driver>;

/** A trusted local module seam, not a QQ login implementation. */
export class ModuleDriver implements Driver {
  readonly id: string; readonly selfId: number;
  private inner?: Driver;
  constructor(private readonly config: CustomDriverConfig, private readonly hooks: DriverHooks) {
    this.id = config.id; this.selfId = config.selfId;
  }
  async start(): Promise<void> {
    const module = await import(pathToFileURL(resolve(this.config.module)).href) as { createDriver?: DriverFactory };
    if (typeof module.createDriver !== 'function') throw new Error(`自定义驱动 ${this.id} 必须导出 createDriver`);
    const driver = await module.createDriver(this.config, this.hooks);
    if (!driver || driver.id !== this.id || driver.selfId !== this.selfId ||
      !['start', 'stop', 'call', 'status'].every(name => typeof (driver as unknown as Record<string, unknown>)[name] === 'function'))
      throw new Error(`自定义驱动 ${this.id} 不符合 Driver 契约`);
    this.inner = driver; await driver.start();
  }
  call(request: ActionRequest, signal?: AbortSignal, timeoutMs?: number): Promise<ActionResponse> {
    if (!this.inner) return Promise.reject(new BotError(1503, '自定义驱动未启动'));
    return this.inner.call(request, signal, timeoutMs);
  }
  status(): DriverStatus { return this.inner?.status() ?? { connected: false, kind: 'custom', pending: 0 }; }
  async stop(): Promise<void> { await this.inner?.stop(); }
}
