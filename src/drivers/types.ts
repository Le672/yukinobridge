import type { ActionRequest, ActionResponse, OneBotEvent } from '../protocol.js';
export interface DriverStatus { connected: boolean; kind: string; pending: number; lastError?: string }
export interface Driver {
  readonly id: string; readonly selfId: number;
  start(): Promise<void>; stop(): Promise<void>;
  call(request: ActionRequest, signal?: AbortSignal): Promise<ActionResponse>;
  status(): DriverStatus;
}
export interface DriverHooks {
  onEvent(event: OneBotEvent): void;
  onState(): void;
  onError(error: unknown): void;
}
