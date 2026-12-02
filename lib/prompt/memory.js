/**
 * 群记忆的 prompt section。
 *
 * 走 section 而不是 context：`PromptContext` 在 DSH 里是「durable user-role snapshot」，
 * 会被写进会话历史；记忆每轮都可能变，走 context 等于每轮往历史里塞一条假用户消息。
 * section 只进 system prompt，不进历史。
 *
 * text 是 provider，每次 assembly 重新求值——「自动注入」的语义就是每轮惰性读，
 * 新会话第一次必然读盘，写入后由 injector.invalidate() 触发下一轮重建。
 */
export const MEMORY_SECTION_NAME = 'qqbot:memory';
/** 排在 rules(400) / persona(440) / extra(460) 之后，人物设定读完后紧接着读现场记忆。 */
export const MEMORY_ORDER = 470;
//# sourceMappingURL=memory.js.map