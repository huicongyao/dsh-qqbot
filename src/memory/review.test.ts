import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildMemoryReviewPrompt,
  MemoryReviewer,
  readLastReview,
  writeLastReview,
  type ReviewGroup,
  type ReviewHost,
} from './review.ts';
import type { ImQQBotConfig } from '../config.ts';
import type { Logger } from '../types.ts';

const NOW = new Date(2026, 0, 1, 4, 0).getTime();
const HOUR = 60 * 60 * 1000;

function logger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function config(overrides?: Partial<{ enabled: boolean; intervalHours: number; atHour: number; atMinute: number; minMessages: number }>): ImQQBotConfig {
  return {
    memory: {
      review: { enabled: true, intervalHours: 48, atHour: 4, atMinute: 0, minMessages: 20, ...overrides },
    },
  } as unknown as ImQQBotConfig;
}

function group(dir: string, sinceReview = 20): ReviewGroup {
  return { key: 'k', scope: 'group', peerId: 'g', dir, sinceReview };
}

function makeHost(groups: ReviewGroup[], run = vi.fn(async () => 2)) {
  const reset = vi.fn();
  const host: ReviewHost = {
    listReviewGroups: () => groups,
    runMemoryReview: run,
    resetReviewActivity: reset,
  };
  return { host, run, reset };
}

describe('记忆整理 prompt', () => {
  it('给判据、不列分类清单', () => {
    const text = buildMemoryReviewPrompt(new Date(NOW), undefined);
    expect(text).toContain('memory list');
    expect(text).toContain('patch / remove');
    expect(text).toContain('log 只写一两行概览');
    expect(text).toContain('下次会话就会丢');
    // 分类清单会把回顾窄化成「找这几类词」
    expect(text).not.toContain('target=person');
    expect(text).not.toContain('新昵称');
    expect(text).not.toContain('群规、黑话');
  });
});

describe('MemoryReviewer 触发', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), 'qq-review-'));
    dirs.push(dir);
    return dir;
  }

  it('首次只在目标小时跑', async () => {
    const dir = tmp();
    const { host, run } = makeHost([group(dir)]);
    const reviewer = new MemoryReviewer(host, config(), logger());

    await reviewer.tick(new Date(2026, 0, 1, 3, 0).getTime());
    expect(run).not.toHaveBeenCalled();

    await reviewer.tick(NOW);
    expect(run).toHaveBeenCalledTimes(1);
    expect(readLastReview(dir)).toBe(NOW);
  });

  it('消息数不够不跑', async () => {
    const { host, run } = makeHost([group(tmp(), 3)]);
    const reviewer = new MemoryReviewer(host, config(), logger());
    await reviewer.tick(NOW);
    expect(run).not.toHaveBeenCalled();
  });

  it('间隔没到不跑，到了跑在下一个目标窗口', async () => {
    const dir = tmp();
    writeLastReview(dir, NOW - 47 * HOUR);
    const { host, run } = makeHost([group(dir)]);
    const reviewer = new MemoryReviewer(host, config(), logger());

    await reviewer.tick(NOW);
    expect(run).not.toHaveBeenCalled();

    await reviewer.tick(NOW + 24 * HOUR);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('到 atMinute 才触发', async () => {
    const dir = tmp();
    const { host, run } = makeHost([group(dir)]);
    const reviewer = new MemoryReviewer(host, config({ atHour: 2, atMinute: 5 }), logger());

    await reviewer.tick(new Date(2026, 0, 1, 2, 4).getTime());
    expect(run).not.toHaveBeenCalled();

    await reviewer.tick(new Date(2026, 0, 1, 2, 5).getTime());
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('成功后清零计数', async () => {
    const dir = tmp();
    const { host, reset } = makeHost([group(dir)]);
    const reviewer = new MemoryReviewer(host, config(), logger());
    await reviewer.tick(NOW);
    expect(reset).toHaveBeenCalledWith('k');
  });

  it('失败后一小时内不重试', async () => {
    const dir = tmp();
    writeLastReview(dir, NOW - 49 * HOUR);
    const run = vi.fn(async () => { throw new Error('boom'); });
    const { host } = makeHost([group(dir)], run);
    const reviewer = new MemoryReviewer(host, config(), logger());

    await reviewer.tick(NOW);
    expect(run).toHaveBeenCalledTimes(1);

    await reviewer.tick(NOW + 30 * 60 * 1000);
    expect(run).toHaveBeenCalledTimes(1);

    await reviewer.tick(NOW + 61 * 60 * 1000);
    expect(run).toHaveBeenCalledTimes(2);
  });
});
