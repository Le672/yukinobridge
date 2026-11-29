import type { ActionRequest, ActionResponse, OneBotEvent } from '../protocol.js';
export interface DriverStatus {
  connected: boolean; kind: string; pending: number; lastError?: string; loginState?: string;
  protection?: { inFlight: boolean; blocked: number; cooldownRemainingMs: number; loginCooldownRemainingMs: number; autoLoginPaused: boolean };
  restartCount?: number; lastEventAt?: number; lastSendSuccessAt?: number;
  resources?: { memoryBytes: number; cpuMs: number; managedHeapBytes: number };
}
export interface Driver {
  readonly id: string; readonly selfId: number;
  start(): Promise<void>; stop(): Promise<void>;
  call(request: ActionRequest, signal?: AbortSignal, timeoutMs?: number): Promise<ActionResponse>;
  status(): DriverStatus;
  capabilities?(): { implementedActions: string[]; outgoingSegments: string[]; backend: string; realAccountVerified: boolean };
}
export interface DriverHooks {
  onEvent(event: OneBotEvent): void;
  onState(): void;
  onError(error: unknown): void;
}
