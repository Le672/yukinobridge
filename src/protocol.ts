import { z } from 'zod';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Params = Record<string, unknown>;
export interface Segment { type: string; data: Record<string, unknown> }
export type Message = string | Segment[];
export interface ActionRequest { action: string; params?: Params; echo?: unknown; timeout_ms?: number }
export interface ActionResponse {
  status: 'ok' | 'async' | 'failed'; retcode: number; data: unknown;
  message?: string; wording?: string; echo?: unknown;
  [key: string]: unknown;
}
export interface OneBotEvent {
  time: number; self_id: number; post_type: string;
  message_type?: string; sub_type?: string; message_id?: number;
  user_id?: number; group_id?: number; message?: Message;
  raw_message?: string; sender?: Record<string, unknown>;
  [key: string]: unknown;
}
export const requestSchema = z.object({
  action: z.string().min(1).max(160).regex(/^[\w.-]+$/),
  params: z.record(z.string(), z.unknown()).optional(), echo: z.unknown().optional(),
  timeout_ms: z.number().int().min(1).max(300000).optional(),
}).passthrough();
export const eventSchema = z.object({
  time: z.number().finite(), self_id: z.number().int().positive(), post_type: z.string().min(1),
}).passthrough();

export class BotError extends Error {
  constructor(public readonly code: number, message: string, public readonly details: Params = {}) { super(message); this.name = 'BotError'; }
}
export function ok(data: unknown = null): ActionResponse { return { status: 'ok', retcode: 0, data }; }
export function failed(code: number, message: string, details: Params = {}): ActionResponse {
  return { ...details, status: 'failed', retcode: code, data: null, message, wording: message };
}
export function isResponse(value: unknown): value is ActionResponse {
  if (!value || typeof value !== 'object') return false;
  const v = value as Params;
  return ['ok', 'async', 'failed'].includes(String(v.status)) && Number.isInteger(v.retcode) && 'data' in v;
}
const escapeText = (s: string) => s.replaceAll('&', '&amp;').replaceAll('[', '&#91;').replaceAll(']', '&#93;');
const escapeArg = (s: string) => escapeText(s).replaceAll(',', '&#44;');
const unescape = (s: string) => s.replaceAll('&#44;', ',').replaceAll('&#91;', '[').replaceAll('&#93;', ']').replaceAll('&amp;', '&');

/** Decode once, after tokenization, so escaped user text cannot create CQ segments. */
export function parseCQ(input: string): Segment[] {
  const result: Segment[] = []; let offset = 0;
  for (const match of input.matchAll(/\[CQ:([\w.-]+)((?:,[^\]]*)?)\]/g)) {
    if (match.index > offset) result.push({ type: 'text', data: { text: unescape(input.slice(offset, match.index)) } });
    const data: Record<string, unknown> = {};
    for (const entry of match[2]!.split(',').slice(1)) {
      const index = entry.indexOf('=');
      if (index > 0) data[entry.slice(0, index)] = unescape(entry.slice(index + 1));
    }
    result.push({ type: match[1]!, data }); offset = match.index + match[0].length;
  }
  if (offset < input.length) result.push({ type: 'text', data: { text: unescape(input.slice(offset)) } });
  return result;
}
export function toCQ(message: Message): string {
  if (typeof message === 'string') return message;
  return message.map(s => s.type === 'text' ? escapeText(String(s.data.text ?? ''))
    : `[CQ:${s.type}${Object.entries(s.data).map(([k, v]) => `,${k}=${escapeArg(String(v))}`).join('')}]`).join('');
}
export function plainText(message: Message | undefined): string {
  return (typeof message === 'string' ? parseCQ(message) : message ?? [])
    .filter(s => s.type === 'text').map(s => String(s.data.text ?? '')).join('');
}
export const segment = {
  text: (text: string): Segment => ({ type: 'text', data: { text } }),
  at: (qq: number | 'all'): Segment => ({ type: 'at', data: { qq: String(qq) } }),
  image: (file: string): Segment => ({ type: 'image', data: { file } }),
  record: (file: string): Segment => ({ type: 'record', data: { file } }),
  video: (file: string): Segment => ({ type: 'video', data: { file } }),
  reply: (id: number): Segment => ({ type: 'reply', data: { id: String(id) } }),
  face: (id: number): Segment => ({ type: 'face', data: { id: String(id) } }),
  json: (data: unknown): Segment => ({ type: 'json', data: { data: JSON.stringify(data) } }),
  node: (userId: number, nickname: string, content: Segment[]): Segment =>
    ({ type: 'node', data: { user_id: userId, nickname, content } }),
};

/** Parameter coercion is only for HTTP forms/query strings, never message contents. */
export function coerceParams(input: Params): Params {
  const output: Params = {};
  const numeric = /(?:^|_)(?:id|uin|duration|count|page|index|size|time|times|interval)$/;
  const boolean = new Set(['enable', 'approve', 'reject_add_request', 'auto_escape', 'no_cache', 'is_dismiss', 'block']);
  for (const [key, value] of Object.entries(input)) {
    if (typeof value !== 'string') { output[key] = value; continue; }
    if (boolean.has(key) && /^(true|false|0|1)$/i.test(value)) output[key] = value === '1' || value.toLowerCase() === 'true';
    else if (numeric.test(key) && /^-?\d+$/.test(value) && Number.isSafeInteger(Number(value))) output[key] = Number(value);
    else if (['message', 'messages', 'context', 'operation', 'headers'].includes(key) && /^[\[{]/.test(value.trim())) {
      try { output[key] = JSON.parse(value); } catch { output[key] = value; }
    } else output[key] = value;
  }
  return output;
}

export const STANDARD_ACTIONS = [
  'send_private_msg', 'send_group_msg', 'send_msg', 'delete_msg', 'get_msg', 'get_forward_msg',
  'send_like', 'set_group_kick', 'set_group_ban', 'set_group_anonymous_ban', 'set_group_whole_ban',
  'set_group_admin', 'set_group_anonymous', 'set_group_card', 'set_group_name', 'set_group_leave',
  'set_group_special_title', 'set_friend_add_request', 'set_group_add_request', 'get_login_info',
  'get_stranger_info', 'get_friend_list', 'get_group_info', 'get_group_list', 'get_group_member_info',
  'get_group_member_list', 'get_group_honor_info', 'get_cookies', 'get_csrf_token', 'get_credentials',
  'get_record', 'get_image', 'can_send_image', 'can_send_record', 'get_status', 'get_version_info',
  'set_restart', 'clean_cache',
] as const;
export const EXTENSION_ACTIONS = [
  'send_forward_msg', 'send_group_forward_msg', 'send_private_forward_msg', 'get_group_msg_history',
  'get_friend_msg_history', 'get_file', 'get_group_file_system_info', 'get_group_root_files',
  'get_group_files_by_folder', 'get_group_file_url', 'upload_group_file', 'upload_private_file',
  'delete_group_file', 'create_group_file_folder', 'delete_group_folder', 'move_group_file',
  'rename_group_file', 'get_private_file_url', 'set_qq_profile', 'set_online_status', 'get_online_clients',
  'get_friend_system_msg', 'get_group_system_msg', 'get_group_essence_msg_list', 'set_essence_msg',
  'delete_essence_msg', 'send_poke', 'group_poke', 'friend_poke', 'set_msg_emoji_like',
  'get_group_at_all_remain', 'set_group_sign', 'get_group_notice', '_get_group_notice',
  '_send_group_notice', 'set_group_portrait', 'set_friend_remark', 'set_group_remark',
  'get_robot_uin_range', 'get_rkey', 'get_version_info', '.handle_quick_operation',
] as const;
