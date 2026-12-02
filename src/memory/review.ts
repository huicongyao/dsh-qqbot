/**
 * 记忆整理 — 低频率的「回顾群聊、补记忆」维护回合。
 *
 * 不另做抽取模型，也不解析 JSON：给同一个 agent 发一条内部消息，让它用自己的
 * 会话上下文、当前记忆和 memory 工具判断该不该写。这一轮只走内部，不向 QQ 投递
 * （见 transport/turn-tracker 的 silent 回合）。
 *
 * 触发刻意低频：默认 24 小时一次、在本地 02:05 之后那一小时内跑，且间隔内至少有 20 条
 * 群消息。信息密度低的群，天天看也看不出一条值得记的。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-llm';
import type { ImQQBotConfig } from '../config.ts';
import type { ChatScope, Logger } from '../types.ts';

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'plugin:dsh-im-qqbot:memory-review': { kind: 'plugin:dsh-im-qqbot:memory-review' };
  }
}

/** 内部维护回合的来源标记：turn-tracker 据此把本回合标成 silent。 */
export const MEMORY_REVIEW_SOURCE = 'plugin:dsh-im-qqbot:memory-review';

const REVIEW_FILE = '.review.json';
const RETRY_AFTER_MS = 60 * 60 * 1000;

/** 一个可整理的群：会话 key、地址、记忆目录、自上次整理以来的消息数。 */
export interface ReviewGroup {
  readonly key: string;
  readonly scope: ChatScope;
  readonly peerId: string;
  readonly dir: string;
  readonly sinceReview: number;
}

/** SessionManager 提供给整理器的最小契约。 */
export interface ReviewHost {
  listReviewGroups(): ReviewGroup[];
  /** 跑一次整理；返回本次 store 新增条数（>=0），失败抛出。 */
  runMemoryReview(group: ReviewGroup, prompt: string): Promise<number>;
  /** 成功整理后把该群的待整理消息数清零。 */
  resetReviewActivity(key: string): void;
}

function formatLocal(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 整理 prompt：给判据，不给分类清单。
 *
 * 列「人/群/你自己」会让模型只去找这几类词；这里只说「不记会丢、会接错」，
 * 写哪一类交给 memory 工具自己的说明。另外要求先 list/read 再写——注入有预算
 * 截断，光看 system prompt 里的那段不足以判断「是不是记过」。
 */
export function buildMemoryReviewPrompt(now: Date, lastReviewAt?: number): string {
  const since = lastReviewAt === undefined ? '上次整理（或建群）' : formatLocal(new Date(lastReviewAt));
  return [
    '[记忆整理 · 内部]',
    `现在是 ${formatLocal(now)}，群里没人说话。这是例行维护，不是群友在找你。`,
    '',
    `先看一眼现有记忆：memory list，再按需 memory read 相关文件。然后把${since}到现在`
      + '的群聊过一遍。',
    '',
    '判断标准：哪些东西如果现在不记，下次会话就会丢，或者再接话会接错？',
    '',
    '写法：',
    '- 已经记过的不重复写；',
    '- 文件满了、或者旧条目不再准确：用 patch / remove 合并、改写或删掉；',
    '- log 只写一两行概览（这段时间聊了什么、有什么结果），不要把聊天内容抄进去；',
    '- 确实没有值得留的就什么都别写，别为了写而写。',
    '',
    '写到哪个分类、写多少，按 memory 工具里的说明判断。写完不用回复任何人，也不用说明过程。',
  ].join('\n');
}

function reviewFile(dir: string): string {
  return join(dir, REVIEW_FILE);
}

/** 上次整理时间；没有/坏了都返回 undefined，让调用方按首次处理。 */
export function readLastReview(dir: string): number | undefined {
  try {
    const parsed = JSON.parse(readFileSync(reviewFile(dir), 'utf8')) as { lastReviewAt?: unknown };
    return typeof parsed.lastReviewAt === 'number' && Number.isFinite(parsed.lastReviewAt)
      ? parsed.lastReviewAt
      : undefined;
  } catch {
    return undefined;
  }
}

/** 记账失败不影响整理本身；文件很小，直接覆盖写。 */
export function writeLastReview(dir: string, at: number): void {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(reviewFile(dir), `{"lastReviewAt":${at}}\n`, 'utf8');
  } catch {
    // 下一次还会再触发，只是频率可能偏高；不值得打断调用方
  }
}

/**
 * 低频调度器。
 *
 * - 每天在本地 `atHour:atMinute` 之后触发（分钟级 tick）；
 * - `intervalHours` 未到不跑（允许 1 分钟余量，避免上次实际写在 02:05:30 时次日 02:05 差半分钟）；
 * - 失败重试不受 `atHour` 限制，否则首次失败要等 24 小时；
 * - 间隔内消息数不够 `minMessages` 就跳过，不消耗「上次整理」时间。
 */
export class MemoryReviewer {
  private readonly running = new Set<string>();
  private readonly retryAt = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly host: ReviewHost,
    private readonly config: ImQQBotConfig,
    private readonly logger: Logger,
  ) {}

  start(ctx: Context): void {
    if (this.config.memory?.review?.enabled !== true) return;
    (ctx as unknown as { effect(fn: () => (() => void) | void, name?: string): void })
      .effect(() => {
        this.timer = setInterval(() => { void this.tick(); }, 60_000);
        this.timer.unref?.();
        return () => {
          if (this.timer !== undefined) clearInterval(this.timer);
        };
      }, 'im-qqbot.memory-review');
  }

  async tick(now: number = Date.now()): Promise<void> {
    const review = this.config.memory?.review;
    if (review?.enabled !== true) return;

    for (const group of this.host.listReviewGroups()) {
      if (this.running.has(group.key)) continue;
      if ((this.retryAt.get(group.key) ?? 0) > now) continue;
      if (group.sinceReview < review.minMessages) continue;

      const retry = this.retryAt.get(group.key) ?? 0;
      if (retry > now) continue;
      const last = readLastReview(group.dir);
      const intervalMs = review.intervalHours * 60 * 60 * 1000;
      if (last !== undefined && now - last < intervalMs - 60_000) continue;

      // 正常触发只在 atHour:atMinute 之后；失败重试（retryAt 已到）不受限
      const clock = new Date(now);
      const inWindow = clock.getHours() === review.atHour && clock.getMinutes() >= review.atMinute;
      if (retry === 0 && !inWindow) continue;

      this.running.add(group.key);
      try {
        const wrote = await this.host.runMemoryReview(group, buildMemoryReviewPrompt(new Date(now), last));
        writeLastReview(group.dir, now);
        this.retryAt.delete(group.key);
        this.host.resetReviewActivity(group.key);
        this.logger.info(`im-qqbot: memory review done group=${group.peerId} wrote=${wrote}`);
      } catch (err) {
        this.retryAt.set(group.key, now + RETRY_AFTER_MS);
        this.logger.warn(`im-qqbot: memory review failed group=${group.peerId}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        this.running.delete(group.key);
      }
    }
  }
}
