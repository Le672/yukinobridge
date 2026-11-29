import { BotError, ok, parseCQ, toCQ } from '../protocol.js';
import type { ActionRequest, ActionResponse, OneBotEvent, Message, Params } from '../protocol.js';
import type { Driver, DriverHooks, DriverStatus } from './types.js';

export class MockDriver implements Driver {
  private connected = false; private nextId = 1000;
  private readonly messages = new Map<number, OneBotEvent>();
  constructor(readonly id: string, readonly selfId: number, private readonly nickname: string, private readonly hooks: DriverHooks) {}
  async start(): Promise<void> { this.connected = true; this.hooks.onState(); }
  async stop(): Promise<void> { this.connected = false; }
  status(): DriverStatus { return { connected: this.connected, kind: 'mock', pending: 0 }; }
  inject(text: string, userId = 20001, groupId?: number): OneBotEvent {
    const event: OneBotEvent = { time: Math.floor(Date.now() / 1000), self_id: this.selfId, post_type: 'message',
      message_type: groupId ? 'group' : 'private', sub_type: groupId ? 'normal' : 'friend', message_id: this.nextId++,
      user_id: userId, message: parseCQ(text), raw_message: text, font: 0,
      sender: { user_id: userId, nickname: '演示用户', card: '', role: 'member' } };
    if (groupId) event.group_id = groupId;
    this.messages.set(event.message_id!, event); this.trim(); this.hooks.onEvent(event); return event;
  }
  private trim(): void { if (this.messages.size > 1000) this.messages.delete(this.messages.keys().next().value!); }
  async call(request: ActionRequest): Promise<ActionResponse> {
    if (!this.connected) throw new BotError(1503, '演示驱动已停止');
    const p: Params = request.params ?? {};
    switch (request.action) {
      case 'get_login_info': return ok({ user_id: this.selfId, nickname: this.nickname });
      case 'get_version_info': return ok({ app_name: 'YukinoBridge Mock', app_version: '0.2.0', protocol_version: 'v11' });
      case 'get_status': return ok({ online: true, good: true });
      case 'get_friend_list': return ok([{ user_id: 20001, nickname: '演示用户', remark: '本地模拟' }]);
      case 'get_group_list': return ok([{ group_id: 30001, group_name: 'YukinoBridge 测试群', member_count: 2, max_member_count: 200 }]);
      case 'get_group_info': return ok({ group_id: Number(p.group_id), group_name: 'YukinoBridge 测试群', member_count: 2, max_member_count: 200 });
      case 'get_group_member_list': return ok([{ group_id: Number(p.group_id), user_id: 20001, nickname: '演示用户', role: 'member' }]);
      case 'get_stranger_info': return ok({ user_id: Number(p.user_id), nickname: '演示用户', sex: 'unknown', age: 0 });
      case 'can_send_image': case 'can_send_record': return ok({ yes: true });
      case 'get_msg': {
        const event = this.messages.get(Number(p.message_id));
        if (!event) throw new BotError(1404, '演示消息不存在');
        return ok({ ...event, real_id: event.message_id });
      }
      case 'delete_msg': return this.messages.delete(Number(p.message_id)) ? ok() : Promise.reject(new BotError(1404, '演示消息不存在'));
      case 'get_group_msg_history': return ok({ messages: [...this.messages.values()].filter(v => v.group_id === Number(p.group_id)).slice(-20) });
      case 'send_msg': case 'send_group_msg': case 'send_private_msg': {
        if (!p.group_id && !p.user_id) throw new BotError(1400, '缺少 group_id 或 user_id');
        if (p.message === undefined) throw new BotError(1400, '缺少 message');
        const message = p.message as Message;
        if (typeof message !== 'string' && !Array.isArray(message)) throw new BotError(1400, 'message 格式错误');
        const event: OneBotEvent = { time: Math.floor(Date.now() / 1000), self_id: this.selfId, post_type: 'message_sent',
          message_type: p.group_id ? 'group' : 'private', message_id: this.nextId++, user_id: this.selfId,
          target_id: Number(p.group_id ?? p.user_id), message: typeof message === 'string' ? (p.auto_escape ? [{ type: 'text', data: { text: message } }] : parseCQ(message)) : message,
          raw_message: toCQ(message), sender: { user_id: this.selfId, nickname: this.nickname } };
        if (p.group_id) event.group_id = Number(p.group_id);
        this.messages.set(event.message_id!, event); this.trim(); this.hooks.onEvent(event); return ok({ message_id: event.message_id });
      }
      default: throw new BotError(1404, `演示驱动未实现 ${request.action}；真实驱动会透明转发该动作`);
    }
  }
}
