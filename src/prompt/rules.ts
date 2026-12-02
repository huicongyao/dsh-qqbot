import type { QQScope } from './scope.ts';

export const RULES_SECTION_NAME = 'qqbot:rules';
export const RULES_ORDER = 400;

/** 固定通道声明：仅告知 QQ 聊天场景，不写语气与行为约束。 */
export const RULES_TEXT = '你正在 QQ 聊天中与用户对话。';

/**
 * 群聊 @ 群友的写法约定。
 *
 * 模型看不到完整 openid（prompt 里只有 …尾号），所以给它一个可写的标记，
 * 出站时由插件换成官方 `<qqbot-at-user />` 标签（见 features/at-mention.ts）。
 */
export const GROUP_AT_RULES_TEXT = [
  '群里可以主动 @ 某个群友：写 [[at:尾号]]，尾号就是对方消息里「…」后面那四位，例如 [[at:030E]]。',
  '一条消息最多 3 个；拿不准尾号就不写，写错的标记会被丢掉。',
  '也可以写 [[at:群名片]]；尾号撞车、重名或认不出的人会被丢掉，那就改用群名片。',
].join('\n');

/**
 * 记忆使用规则：一行行为约束，比工具描述更容易被遵守。
 * 只加在群聊——群记忆是按群分区的，私聊没有。
 */
export const MEMORY_RULES_TEXT = '想不起来的事先 memory search，别瞎编；有人问「上次/之前」，先查再答。记忆只属于这个群，不要读别的群的目录。';

/**
 * 按会话类型生成规则段：群聊多 @ 写法与记忆规则，私聊不需要。
 * memoryEnabled=false 时不写记忆规则——否则模型会被要求用一个不可用的工具。
 */
export function rulesText(scope: QQScope, memoryEnabled = true): string {
  const base = scope === 'group' ? `${RULES_TEXT}\n\n${GROUP_AT_RULES_TEXT}` : RULES_TEXT;
  return scope === 'group' && memoryEnabled ? `${base}\n\n${MEMORY_RULES_TEXT}` : base;
}
