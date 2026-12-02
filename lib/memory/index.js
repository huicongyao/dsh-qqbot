/**
 * 群记忆 — 按群分区的长期事实，跨会话存活。
 *
 * 与群历史 / 会话的分工：
 * - 群历史（group-history）：30 分钟内的即时上下文，不落盘
 * - 会话 + 宿主压缩：当前对话脉络
 * - 这里：群档案、人物卡、索引、日记，写进 system prompt 的一小块
 */
export { groupKeyOf, memoryRoot, GroupMemoryStore, DEFAULT_LIMITS, MEMORY_TARGETS, validateEntry } from "./store.js";
export { estimateTokens, renderWithinBudget } from "./budget.js";
export { parseEntries, renderEntries, renderEntry, findUnique, applyPatch, todayKey } from "./entries.js";
//# sourceMappingURL=index.js.map