import type { Config } from './config.js';
import type { ActionRequest, Params } from './protocol.js';
import { parseCQ } from './protocol.js';

export const isWriteAction = (action: string): boolean => /^(?:send_|upload_|set_|delete_|create_|move_|rename_)/.test(action) || action.endsWith('_poke');
export function actionTimeout(config: Config, request: ActionRequest): number {
  if (request.action.includes('forward')) return config.forwardActionTimeoutMs;
  const hasMedia = (value: unknown, depth = 0): boolean => depth <= 8 && Array.isArray(value) && value.some(item => {
    const segment = item as { type?: string; data?: Params } | null;
    return !!segment && (['image', 'record', 'video', 'file'].includes(segment.type ?? '')
      || (segment.type === 'node' && hasMedia(segment.data?.content, depth + 1)));
  });
  const message = request.params?.message;
  return /^(?:upload_|get_forward_msg)/.test(request.action) || hasMedia(typeof message === 'string' ? parseCQ(message) : message)
    ? config.mediaActionTimeoutMs : config.actionTimeoutMs;
}
