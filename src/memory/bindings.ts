/**
 * agent ↔ 记忆绑定的单一来源。
 *
 * 工具注册是全局的（tools.register 一次），但 `execute(args, exec)` 只拿到 `exec.agent`。
 * 用会话表反查会有洞：桌面续聊、主动推送、fork 出来的子会话都可能不在表里。
 * 所以 attachPrompt 时把绑定塞进这个 WeakMap，工具只认这里。
 */
import type { GroupMemoryStore } from './store.ts';
import type { MemoryInjector } from './inject.ts';

export interface MemoryBinding {
  readonly store: GroupMemoryStore;
  readonly injector: MemoryInjector;
}

export const memoryBindings = new WeakMap<object, MemoryBinding>();

export function bindMemory(agent: object, binding: MemoryBinding): void {
  memoryBindings.set(agent, binding);
}

export function memoryBindingOf(agent: unknown): MemoryBinding | undefined {
  if (typeof agent !== 'object' || agent === null) return undefined;
  return memoryBindings.get(agent);
}
