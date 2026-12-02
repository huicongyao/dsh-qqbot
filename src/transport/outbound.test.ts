import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createOutboundHandler, createTurnTracker } from './outbound.ts';
import { QqInputRegistry } from './qq-input-origin.ts';
import type { QQBotSender, StreamSessionLike } from './outbound-buffer.ts';
import type { SessionManager, SessionRecord } from '../session/index.ts';
import type { ImQQBotConfig } from '../config.ts';
import type { Logger, ReplyTarget } from '../types.ts';
import { GroupMemberDirectory } from '../features/at-mention.ts';

function createLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function createSession(): StreamSessionLike {
  return { update: vi.fn().mockResolvedValue(undefined), complete: vi.fn().mockResolvedValue(undefined) };
}

function createBot(session: StreamSessionLike): QQBotSender {
  return {
    sendMarkdown: vi.fn().mockResolvedValue(undefined),
    openStream: vi.fn(() => session),
  };
}

const c2cTarget: ReplyTarget = { scope: 'c2c', targetId: 'user1', msgId: 'msg1' };
const groupTarget: ReplyTarget = { scope: 'group', targetId: 'group1', msgId: 'msg1' };

function createRecord(target: ReplyTarget, sessionId = 'sess-qq'): SessionRecord {
  return {
    sessionKey: 'k',
    sessionId,
    replyTarget: target,
    agent: {},
    handle: {},
    createdAt: 0,
    lastActiveAt: 0,
  } as unknown as SessionRecord;
}

function createConfig(overrides?: Partial<ImQQBotConfig>): ImQQBotConfig {
  return {
    streaming: true,
    textChunkLimit: 4500,
    showToolResults: false,
    ...overrides,
  } as unknown as ImQQBotConfig;
}

/** 组装 handler：manager 按 sessionId 返回 record（默认 c2c 私聊） */
function setup(opts?: {
  record?: SessionRecord | undefined;
  config?: ImQQBotConfig;
  deliverer?: { deliver: ReturnType<typeof vi.fn> };
  directory?: GroupMemberDirectory;
}) {
  const session = createSession();
  const bot = createBot(session);
  const record = 'record' in (opts ?? {}) ? opts!.record : createRecord(c2cTarget);
  const manager = {
    findBySessionId: vi.fn((id: string) => (id === 'sess-qq' ? record : undefined)),
  } as unknown as SessionManager;
  const outbound = createOutboundHandler(
    manager, bot, opts?.config ?? createConfig(), createLogger(), undefined, opts?.deliverer, undefined, opts?.directory,
  );
  return { outbound, bot, session };
}

const delta = (attemptId: string, text: string) => ({ kind: 'text-delta' as const, attemptId, text });
const start = (attemptId: string) => ({ kind: 'attempt-start' as const, attemptId });

describe('OutboundRouter.routeStreamFrame', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('流式帧路由到会话 buffer：openStream + update', async () => {
    const { outbound, bot, session } = setup();

    outbound.routeStreamFrame('sess-qq', start('a1'));
    outbound.routeStreamFrame('sess-qq', delta('a1', 'hello'));
    await vi.advanceTimersByTimeAsync(200);

    expect(bot.openStream).toHaveBeenCalledTimes(1);
    expect(session.update).toHaveBeenCalledWith('hello');
  });

  it('attempt 切换 reset：同一条流式消息被新内容全量重写', async () => {
    const { outbound, bot, session } = setup();

    outbound.routeStreamFrame('sess-qq', start('a1'));
    outbound.routeStreamFrame('sess-qq', delta('a1', 'partial'));
    await vi.advanceTimersByTimeAsync(200);
    expect(session.update).toHaveBeenCalledWith('partial');

    outbound.routeStreamFrame('sess-qq', start('a2'));
    outbound.routeStreamFrame('sess-qq', delta('a2', 'full'));
    await vi.advanceTimersByTimeAsync(200);

    expect(bot.openStream).toHaveBeenCalledTimes(1); // 流式会话复用
    expect(session.update).toHaveBeenNthCalledWith(2, 'full'); // 全量替换
  });

  it('agent replacement（attemptId 重叠）：start 帧无条件重置', async () => {
    const { outbound, bot, session } = setup();

    outbound.routeStreamFrame('sess-qq', start('sess-qq:1'));
    outbound.routeStreamFrame('sess-qq', delta('sess-qq:1', 'stale'));
    await vi.advanceTimersByTimeAsync(200);
    expect(session.update).toHaveBeenCalledWith('stale');

    // agent replacement 后 attempt 计数重启，attemptId 与旧 agent 相同
    outbound.routeStreamFrame('sess-qq', start('sess-qq:1'));
    outbound.routeStreamFrame('sess-qq', delta('sess-qq:1', 'fresh'));
    await vi.advanceTimersByTimeAsync(200);

    expect(bot.openStream).toHaveBeenCalledTimes(1);
    expect(session.update).toHaveBeenNthCalledWith(2, 'fresh'); // 全量替换，无残留
  });

  it('迟到帧（旧 attemptId）被丢弃', async () => {
    const { outbound, session } = setup();

    outbound.routeStreamFrame('sess-qq', start('a1'));
    outbound.routeStreamFrame('sess-qq', delta('a1', 'x'));
    outbound.routeStreamFrame('sess-qq', start('a2'));
    outbound.routeStreamFrame('sess-qq', delta('a1', 'late')); // a1 的迟到帧
    await vi.advanceTimersByTimeAsync(200);

    expect(session.update).not.toHaveBeenCalledWith(expect.stringContaining('late'));
  });

  it('非 QQ 会话（无 record）忽略流式帧', async () => {
    const { outbound, bot } = setup({ record: undefined });

    outbound.routeStreamFrame('sess-web', start('a1'));
    outbound.routeStreamFrame('sess-web', delta('a1', 'hello'));
    await vi.advanceTimersByTimeAsync(200);

    expect(bot.openStream).not.toHaveBeenCalled();
    expect(bot.sendMarkdown).not.toHaveBeenCalled();
  });

  it('群聊不流式：帧累积后由 assistant/message 静态发送', async () => {
    const { outbound, bot } = setup({ record: createRecord(groupTarget) });

    outbound.routeStreamFrame('sess-qq', start('a1'));
    outbound.routeStreamFrame('sess-qq', delta('a1', 'group reply'));
    await vi.advanceTimersByTimeAsync(200);

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'group reply' }] } },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(bot.openStream).not.toHaveBeenCalled();
    expect(bot.sendMarkdown).toHaveBeenCalledWith(groupTarget, 'group reply');
  });

  it('assistant/message 到达时收尾流式：complete 且不重复静态发送', async () => {
    const { outbound, bot, session } = setup();

    outbound.routeStreamFrame('sess-qq', start('a1'));
    outbound.routeStreamFrame('sess-qq', delta('a1', 'hello'));
    await vi.advanceTimersByTimeAsync(200);

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'hello' }] } },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(session.complete).toHaveBeenCalledTimes(1);
    expect(bot.sendMarkdown).not.toHaveBeenCalled();
  });

  it('旧通道回归：durable assistant/chunk 事件仍进 buffer', async () => {
    const { outbound, bot, session } = setup();

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'assistant/chunk',
      data: { chunk: { type: 'text-delta', text: 'legacy' } },
    });
    await vi.advanceTimersByTimeAsync(200);

    expect(bot.openStream).toHaveBeenCalledTimes(1);
    expect(session.update).toHaveBeenCalledWith('legacy');
  });
});

describe('OutboundRouter: deliverables/presented', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const presentedEvent = (callId: string, files: Array<{ path: string; description?: string }>) => ({
    type: 'deliverables/presented',
    data: { turn: 1, callId, files },
  });
  const turnEnd = { type: 'turn/end', data: { reason: { kind: 'stop' } } };
  const record = createRecord(c2cTarget);

  it('轮末投递声明的文件，且在文本之后', async () => {
    const deliver = vi.fn().mockResolvedValue(undefined);
    const { outbound, bot } = setup({ deliverer: { deliver } });

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, presentedEvent('c1', [{ path: '/tmp/report.xlsx' }]));
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'final reply' }] } },
    });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, turnEnd);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();

    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith(record.replyTarget, [{ path: '/tmp/report.xlsx' }]);
    // 文本先于文件：markdown 发送的调用序在 deliver 之前
    const textOrder = (bot.sendMarkdown as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
    expect(textOrder).toBeLessThan(deliver.mock.invocationCallOrder[0]);
  });

  it('同 callId 去重：事件重放不重复投递', async () => {
    const deliver = vi.fn().mockResolvedValue(undefined);
    const { outbound } = setup({ deliverer: { deliver } });

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, presentedEvent('c1', [{ path: '/tmp/a.png' }]));
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, presentedEvent('c1', [{ path: '/tmp/a.png' }]));
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, presentedEvent('c2', [{ path: '/tmp/b.png' }]));
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, turnEnd);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();

    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith(record.replyTarget, [{ path: '/tmp/a.png' }, { path: '/tmp/b.png' }]);
  });

  it('assistant/message 在途文本未送达前不投递文件（等待 pending 发送完成）', async () => {
    let resolveText: (() => void) | undefined;
    const textTask = new Promise<void>((resolve) => { resolveText = resolve; });
    const bot: QQBotSender = {
      sendMarkdown: vi.fn(() => textTask),
      openStream: vi.fn(() => createSession()),
    };
    const record = createRecord(c2cTarget);
    const manager = {
      findBySessionId: vi.fn(() => record),
    } as unknown as SessionManager;
    const deliver = vi.fn().mockResolvedValue(undefined);
    const outbound = createOutboundHandler(manager, bot, createConfig(), createLogger(), undefined, { deliver });

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, presentedEvent('c1', [{ path: '/tmp/a.png' }]));
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'reply' }] } },
    });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, turnEnd);
    await Promise.resolve();
    await Promise.resolve();
    expect(deliver).not.toHaveBeenCalled(); // 文本仍在途

    resolveText?.();
    for (let i = 0; i < 10; i++) await Promise.resolve(); // 冲刷 catch 派生 + Promise.all 的微任务链
    expect(deliver).toHaveBeenCalledTimes(1); // 文本送达后才投递
  });

  it('配置关闭时不投递', async () => {
    const deliver = vi.fn().mockResolvedValue(undefined);
    const { outbound } = setup({
      config: createConfig({ sendFile: { restrictPaths: true, extraRoots: [], sendPresentedFiles: false, maxFiles: 4 } as ImQQBotConfig['sendFile'] }),
      deliverer: { deliver },
    });

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, presentedEvent('c1', [{ path: '/tmp/a.png' }]));
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, turnEnd);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();

    expect(deliver).not.toHaveBeenCalled();
  });

  it('异常结束的轮次仍投递已声明的文件（宿主契约：失败不撤销声明）', async () => {
    const deliver = vi.fn().mockResolvedValue(undefined);
    const { outbound, bot } = setup({ deliverer: { deliver } });

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, presentedEvent('c1', [{ path: '/tmp/a.png' }]));
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'turn/end',
      data: { reason: { kind: 'error', error: { code: 'E_BROKEN', message: 'boom' } } },
    });
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();

    expect(bot.sendMarkdown).toHaveBeenCalledWith(c2cTarget, expect.stringContaining('E_BROKEN'));
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('未提供投递器时静默跳过（老环境降级）', async () => {
    const { outbound, bot } = setup();

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, presentedEvent('c1', [{ path: '/tmp/a.png' }]));
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, turnEnd);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();

    expect(bot.sendMarkdown).not.toHaveBeenCalled();
  });

  it('QQ 入站回合保持被动回复，同回合里的后续消息不改判', async () => {
    const inputs = new QqInputRegistry();
    inputs.register('msg-qq');
    const session = createSession();
    const bot = createBot(session);
    const record = createRecord(c2cTarget);
    const manager = {
      findBySessionId: vi.fn((id: string) => (id === 'sess-qq' ? record : undefined)),
    } as unknown as SessionManager;
    const config = createConfig();
    const tracker = createTurnTracker(manager, config, createLogger(), inputs);
    const outbound = createOutboundHandler(manager, bot, config, createLogger(), undefined, undefined, tracker);

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, { type: 'turn/start', data: { turn: 1 } });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'user/message',
      data: { id: 'msg-qq', source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] },
    });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'user/message',
      data: { source: { kind: 'time-context' }, content: [{ type: 'text', text: '现在是凌晨' }] },
    });
    outbound.routeStreamFrame('sess-qq', start('a1'));
    outbound.routeStreamFrame('sess-qq', delta('a1', 'hello'));
    await vi.advanceTimersByTimeAsync(200);

    expect(bot.openStream).toHaveBeenCalledTimes(1);
    expect(bot.sendMarkdown).not.toHaveBeenCalled();
  });

  it('非被动回复的消息主动推送，不复用上一条 msgId，下一轮恢复被动', async () => {
    const session = createSession();
    const bot = createBot(session);
    const record = createRecord(c2cTarget);
    const manager = {
      findBySessionId: vi.fn((id: string) => (id === 'sess-qq' ? record : undefined)),
    } as unknown as SessionManager;
    const outbound = createOutboundHandler(manager, bot, createConfig(), createLogger());

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, { type: 'turn/start', data: { turn: 2 } });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'user/message',
      data: { source: { kind: 'schedule' }, content: [{ type: 'text', text: '念头' }] },
    });
    outbound.routeStreamFrame('sess-qq', start('a1'));
    outbound.routeStreamFrame('sess-qq', delta('a1', 'hello qq'));
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'hello qq' }] } },
    });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'turn/end',
      data: { turn: 2, reason: { kind: 'completed' } },
    });
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();

    expect(bot.openStream).not.toHaveBeenCalled();
    expect(bot.sendMarkdown).toHaveBeenCalledWith(
      { scope: 'c2c', targetId: 'user1', forceProactive: true },
      'hello qq',
    );

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'later' }] } },
    });
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    expect(bot.sendMarkdown).toHaveBeenCalledWith(c2cTarget, 'later');
  });

  it('迟到的上一轮结束不清掉当前回合', async () => {
    const session = createSession();
    const bot = createBot(session);
    const record = createRecord(c2cTarget);
    const manager = {
      findBySessionId: vi.fn((id: string) => (id === 'sess-qq' ? record : undefined)),
    } as unknown as SessionManager;
    const outbound = createOutboundHandler(manager, bot, createConfig(), createLogger());

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, { type: 'turn/start', data: { turn: 2 } });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'user/message',
      data: { source: { kind: 'schedule' }, content: [{ type: 'text', text: '念头' }] },
    });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'completed' } },
    });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'assistant/message',
      data: { turn: 2, message: { content: [{ type: 'text', text: 'still pushing' }] } },
    });
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();

    expect(bot.sendMarkdown).toHaveBeenCalledWith(
      { scope: 'c2c', targetId: 'user1', forceProactive: true },
      'still pushing',
    );
  });

  it('没有有效回合号时不记归属', async () => {
    const session = createSession();
    const bot = createBot(session);
    const record = createRecord(c2cTarget);
    const manager = {
      findBySessionId: vi.fn((id: string) => (id === 'sess-qq' ? record : undefined)),
    } as unknown as SessionManager;
    const outbound = createOutboundHandler(manager, bot, createConfig(), createLogger());

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, { type: 'turn/start', data: {} });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'user/message',
      data: { source: { kind: 'schedule' }, content: [{ type: 'text', text: '念头' }] },
    });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'hello' }] } },
    });
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();

    expect(bot.sendMarkdown).toHaveBeenCalledWith(c2cTarget, 'hello');
  });

  it('同一回合里后到的 QQ 入站压过已经记成主动的消息', async () => {
    const inputs = new QqInputRegistry();
    inputs.register('msg-late');
    const session = createSession();
    const bot = createBot(session);
    const record = createRecord(c2cTarget);
    const manager = {
      findBySessionId: vi.fn((id: string) => (id === 'sess-qq' ? record : undefined)),
    } as unknown as SessionManager;
    const config = createConfig();
    const tracker = createTurnTracker(manager, config, createLogger(), inputs);
    const outbound = createOutboundHandler(manager, bot, config, createLogger(), undefined, undefined, tracker);

    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, { type: 'turn/start', data: { turn: 3 } });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'user/message',
      data: { source: { kind: 'schedule' }, content: [{ type: 'text', text: '念头' }] },
    });
    outbound.routeSessionEvent({ header: { id: 'sess-qq' } }, {
      type: 'user/message',
      data: { id: 'msg-late', source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] },
    });
    outbound.routeStreamFrame('sess-qq', start('a1'));
    outbound.routeStreamFrame('sess-qq', delta('a1', 'still passive'));
    await vi.advanceTimersByTimeAsync(200);

    expect(bot.openStream).toHaveBeenCalledTimes(1);
    expect(bot.sendMarkdown).not.toHaveBeenCalled();
  });
});

describe('OutboundRouter: 主动推送策略与非 QQ 会话', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const sid = { header: { id: 'sess-qq' } };
  const externalInput = { type: 'user/message', data: { id: 'desktop-1', source: { kind: 'user' } } };
  const reply = (text: string) => ({
    type: 'assistant/message',
    data: { turn: 7, message: { content: [{ type: 'text', text }] } },
  });

  async function runExternalTurn(target: ReplyTarget, externalTurns?: 'off' | 'c2c' | 'all') {
    const bot = createBot(createSession());
    const record = createRecord(target);
    const manager = {
      findBySessionId: vi.fn((id: string) => (id === 'sess-qq' ? record : undefined)),
    } as unknown as SessionManager;
    const config = createConfig(externalTurns ? { proactiveDelivery: { externalTurns } } : undefined);
    const outbound = createOutboundHandler(manager, bot, config, createLogger());

    outbound.routeSessionEvent(sid, { type: 'turn/start', data: { turn: 7 } });
    outbound.routeSessionEvent(sid, externalInput);
    outbound.routeSessionEvent(sid, reply('from desktop'));
    await vi.advanceTimersByTimeAsync(0);
    return bot;
  }

  it.each([
    ['c2c 默认策略：私聊外部回合主动推送', c2cTarget, undefined, true],
    ['c2c 默认策略：群聊外部回合不推送', groupTarget, undefined, false],
    ['all：群聊外部回合也推送', groupTarget, 'all' as const, true],
    ['off：私聊外部回合不推送', c2cTarget, 'off' as const, false],
  ])('%s', async (_name, target, policy, delivered) => {
    const bot = await runExternalTurn(target, policy);
    if (delivered) {
      expect(bot.sendMarkdown).toHaveBeenCalledWith(
        { scope: target.scope, targetId: target.targetId, forceProactive: true },
        'from desktop',
      );
    } else {
      expect(bot.sendMarkdown).not.toHaveBeenCalled();
    }
  });

  it('非 QQ 会话的回合不进入状态表', () => {
    const manager = { findBySessionId: vi.fn(() => undefined) } as unknown as SessionManager;
    const config = createConfig();
    const tracker = createTurnTracker(manager, config, createLogger());
    const outbound = createOutboundHandler(
      manager, createBot(createSession()), config, createLogger(), undefined, undefined, tracker,
    );

    outbound.routeSessionEvent({ header: { id: 'sess-web' } }, { type: 'turn/start', data: { turn: 1 } });

    expect(tracker.activeTurns).toBe(0);
  });

  it('会话已回收时按 deliveryAddress 主动推送，交付文件发往同一目标', async () => {
    const bot = createBot(createSession());
    const deliver = vi.fn().mockResolvedValue(undefined);
    const manager = {
      findBySessionId: vi.fn(() => undefined),
      deliveryAddress: vi.fn((id: string) => (id === 'sess-qq' ? { scope: 'c2c', targetId: 'user1' } : undefined)),
    } as unknown as SessionManager;
    const outbound = createOutboundHandler(manager, bot, createConfig(), createLogger(), undefined, { deliver });

    outbound.routeSessionEvent(sid, { type: 'turn/start', data: { turn: 7 } });
    outbound.routeSessionEvent(sid, { type: 'user/message', data: { source: { kind: 'schedule' } } });
    outbound.routeSessionEvent(sid, { type: 'deliverables/presented', data: { turn: 7, callId: 'c1', files: [{ path: '/tmp/a.png' }] } });
    outbound.routeSessionEvent(sid, reply('scheduled'));
    outbound.routeSessionEvent(sid, { type: 'turn/end', data: { turn: 7, reason: { kind: 'completed' } } });
    for (let i = 0; i < 10; i++) await Promise.resolve();

    const pushed = { scope: 'c2c', targetId: 'user1', forceProactive: true };
    expect(bot.sendMarkdown).toHaveBeenCalledWith(pushed, 'scheduled');
    expect(deliver).toHaveBeenCalledWith(pushed, [{ path: '/tmp/a.png' }]);
  });

  it('回合结束释放本回合认领的 QQ 入站登记', () => {
    const inputs = new QqInputRegistry();
    inputs.register('msg-qq');
    const record = createRecord(c2cTarget);
    const manager = { findBySessionId: vi.fn(() => record) } as unknown as SessionManager;
    const config = createConfig();
    const tracker = createTurnTracker(manager, config, createLogger(), inputs);
    const outbound = createOutboundHandler(
      manager, createBot(createSession()), config, createLogger(), undefined, undefined, tracker,
    );

    outbound.routeSessionEvent(sid, { type: 'turn/start', data: { turn: 1 } });
    outbound.routeSessionEvent(sid, { type: 'user/message', data: { id: 'msg-qq', source: { kind: 'user' } } });
    expect(inputs.has('msg-qq')).toBe(true);
    outbound.routeSessionEvent(sid, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });

    expect(inputs.has('msg-qq')).toBe(false);
    expect(tracker.activeTurns).toBe(0);
  });
});

describe('OutboundRouter: tool/result', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const sid = { header: { id: 'sess-qq' } };
  const toolCall = (callId: string, name = 'bash') => ({
    type: 'tool/call',
    data: { turn: 1, step: 1, callId, name, arguments: '{"command":"ls -l"}' },
  });
  const toolResult = (callId: string, text: string, isError = false) => ({
    type: 'tool/result',
    data: {
      turn: 1,
      step: 1,
      message: { source: { kind: 'tool', callId }, content: [{ type: 'text', text }], isError },
    },
  });

  it('开关打开时把工具结果发到当前会话', async () => {
    const { outbound, bot } = setup({ config: createConfig({ showToolResults: true }) });

    outbound.routeSessionEvent(sid, toolCall('call-1'));
    outbound.routeSessionEvent(sid, toolResult('call-1', 'total 0'));
    await vi.advanceTimersByTimeAsync(0);

    expect(bot.sendMarkdown).toHaveBeenCalledWith(c2cTarget, '🔧 `bash` 完成\ntotal 0');
  });

  it('开关关闭时不发成功结果', async () => {
    const { outbound, bot } = setup();

    outbound.routeSessionEvent(sid, toolCall('call-1'));
    outbound.routeSessionEvent(sid, toolResult('call-1', 'total 0'));
    await vi.advanceTimersByTimeAsync(0);

    expect(bot.sendMarkdown).not.toHaveBeenCalled();
  });

  it('工具错误始终发送（即使开关关闭）', async () => {
    const { outbound, bot } = setup();

    outbound.routeSessionEvent(sid, toolCall('call-1'));
    outbound.routeSessionEvent(sid, toolResult('call-1', 'exit code 1', true));
    await vi.advanceTimersByTimeAsync(0);

    expect(bot.sendMarkdown).toHaveBeenCalledWith(c2cTarget, '❌ 工具 `bash` 执行失败\nexit code 1');
  });

  it('未登记过的 callId 不投递（避免重放/迟到结果刷屏）', async () => {
    const { outbound, bot } = setup({ config: createConfig({ showToolResults: true }) });

    outbound.routeSessionEvent(sid, toolResult('call-x', 'orphan'));
    await vi.advanceTimersByTimeAsync(0);

    expect(bot.sendMarkdown).not.toHaveBeenCalled();
  });
});

describe('OutboundRouter: turn/end blocked（归档门禁）', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function setupWithArchive(archived: boolean) {
    const session = createSession();
    const bot = createBot(session);
    const record = createRecord(c2cTarget);
    const manager = {
      findBySessionId: vi.fn((id: string) => (id === 'sess-qq' ? record : undefined)),
      isSessionArchived: vi.fn(() => archived),
    } as unknown as SessionManager;
    const outbound = createOutboundHandler(manager, bot, createConfig(), createLogger());
    return { outbound, bot };
  }

  const blockedTurnEnd = { type: 'turn/end', data: { turn: 1, reason: { kind: 'blocked' } } };
  const sid = { header: { id: 'sess-qq' } };

  it('归档会话的 blocked 回合回复可操作提示，而不是静默', async () => {
    // 归档门禁拒绝的回合没有 user/message，用户侧原本什么都收不到
    const { outbound, bot } = setupWithArchive(true);

    outbound.routeSessionEvent(sid, blockedTurnEnd);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();

    expect(bot.sendMarkdown).toHaveBeenCalledWith(c2cTarget, expect.stringContaining('这条对话已经归档'));
  });

  it('非归档的 blocked 只给通用提示（不误报归档）', async () => {
    const { outbound, bot } = setupWithArchive(false);

    outbound.routeSessionEvent(sid, blockedTurnEnd);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();

    expect(bot.sendMarkdown).toHaveBeenCalledWith(c2cTarget, expect.stringContaining('这一轮没有处理成功'));
    expect(bot.sendMarkdown).not.toHaveBeenCalledWith(c2cTarget, expect.stringContaining('已归档'));
  });
});

describe('OutboundRouter: 群聊出站 @ 群友', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const ZHANG = '0488A7CE41FC01B9EA0974B3B2B3030E';
  const sid = { header: { id: 'sess-qq' } };

  function groupSetup() {
    const directory = new GroupMemberDirectory();
    directory.record(groupTarget.targetId, ZHANG, '张三');
    return setup({ record: createRecord(groupTarget), directory });
  }

  it('[[at:尾号]] 换成官方 @ 标签（直接 assistant/message 路径）', async () => {
    const { outbound, bot } = groupSetup();

    outbound.routeSessionEvent(sid, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '[[at:030E]] 你来' }] } },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(bot.sendMarkdown).toHaveBeenCalledWith(
      groupTarget,
      `<qqbot-at-user id="${ZHANG}" /> 你来`,
    );
  });

  it('流式帧累积后 flush 也做替换（群聊不流式，走静态发送）', async () => {
    const { outbound, bot } = groupSetup();

    outbound.routeStreamFrame('sess-qq', start('a1'));
    outbound.routeStreamFrame('sess-qq', delta('a1', '叫一下 [[at:030E]] '));
    outbound.routeSessionEvent(sid, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '叫一下 [[at:030E]] ' }] } },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(bot.sendMarkdown).toHaveBeenCalledWith(groupTarget, `叫一下 <qqbot-at-user id="${ZHANG}" /> `);
  });

  it('认不出的尾号整段丢掉，不把 [[at:...]] 漏给用户', async () => {
    const { outbound, bot } = groupSetup();

    outbound.routeSessionEvent(sid, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '走了 [[at:FFFF]] 别等' }] } },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(bot.sendMarkdown).toHaveBeenCalledWith(groupTarget, '走了 别等');
  });

  it('私聊不做 @ 解析，只把标记清掉（不把内部语法漏出去）', async () => {
    const directory = new GroupMemberDirectory();
    directory.record(c2cTarget.targetId, ZHANG, '张三');
    const { outbound, bot } = setup({ directory });

    outbound.routeSessionEvent(sid, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '[[at:030E]] 你来' }] } },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(bot.sendMarkdown).toHaveBeenCalledWith(c2cTarget, '你来');
  });

  it('没注入目录时群聊只清理标记，不发坏标签', async () => {
    const { outbound, bot } = setup({ record: createRecord(groupTarget) });

    outbound.routeSessionEvent(sid, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '[[at:030E]] 你来' }] } },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(bot.sendMarkdown).toHaveBeenCalledWith(groupTarget, '你来');
  });
});

describe('OutboundRouter: 记忆整理静默回合', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const sid = { header: { id: 'sess-qq' } };
  const reviewInput = {
    type: 'user/message',
    data: {
      id: 'review-1',
      source: { kind: 'plugin:dsh-im-qqbot:memory-review' },
      content: [{ type: 'text', text: '回顾群聊' }],
    },
  };
  const assistant = (text: string) => ({
    type: 'assistant/message',
    data: { turn: 1, message: { content: [{ type: 'text', text }] } },
  });

  function build(inputs?: QqInputRegistry, hooks?: {
    muted?: boolean;
    mark?: ReturnType<typeof vi.fn>;
    clear?: ReturnType<typeof vi.fn>;
    end?: ReturnType<typeof vi.fn>;
  }) {
    const session = createSession();
    const bot = createBot(session);
    const record = createRecord(c2cTarget);
    const manager = {
      findBySessionId: vi.fn((id: string) => (id === 'sess-qq' ? record : undefined)),
      isMemoryReviewMuted: () => hooks?.muted === true,
      markMemoryReviewTurn: hooks?.mark ?? vi.fn(),
      clearMemoryReviewMute: hooks?.clear ?? vi.fn(),
      noteTurnEnd: hooks?.end ?? vi.fn(),
    } as unknown as SessionManager;
    const config = createConfig();
    const tracker = inputs === undefined ? undefined : createTurnTracker(manager, config, createLogger(), inputs);
    const outbound = createOutboundHandler(manager, bot, config, createLogger(), undefined, undefined, tracker);
    return { outbound, bot };
  }

  it('review 回合整轮不投递（含流式与轮末）', async () => {
    const { outbound, bot } = build();

    outbound.routeSessionEvent(sid, { type: 'turn/start', data: { turn: 1 } });
    outbound.routeSessionEvent(sid, reviewInput);
    outbound.routeStreamFrame('sess-qq', start('a1'));
    outbound.routeStreamFrame('sess-qq', delta('a1', '记好了'));
    outbound.routeSessionEvent(sid, assistant('记好了'));
    outbound.routeSessionEvent(sid, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    await vi.advanceTimersByTimeAsync(200);

    expect(bot.openStream).not.toHaveBeenCalled();
    expect(bot.sendMarkdown).not.toHaveBeenCalled();
  });

  it('review 回合中途真人说话，恢复投递', async () => {
    const inputs = new QqInputRegistry();
    inputs.register('qq-1');
    const { outbound, bot } = build(inputs);

    outbound.routeSessionEvent(sid, { type: 'turn/start', data: { turn: 1 } });
    outbound.routeSessionEvent(sid, reviewInput);
    outbound.routeSessionEvent(sid, {
      type: 'user/message',
      data: { id: 'qq-1', source: { kind: 'user' }, content: [{ type: 'text', text: '在吗' }] },
    });
    outbound.routeStreamFrame('sess-qq', start('a1'));
    outbound.routeStreamFrame('sess-qq', delta('a1', '在'));
    outbound.routeSessionEvent(sid, assistant('在'));
    await vi.advanceTimersByTimeAsync(200);

    expect(bot.openStream).toHaveBeenCalledTimes(1);
  });

  it('blocked 的 review 回合没有 user/message 也不投递（预置 mute）', async () => {
    const { outbound, bot } = build(undefined, { muted: true });

    outbound.routeSessionEvent(sid, { type: 'turn/start', data: { turn: 1 } });
    outbound.routeSessionEvent(sid, { type: 'turn/end', data: { turn: 1, reason: { kind: 'blocked' } } });
    await vi.advanceTimersByTimeAsync(0);

    expect(bot.sendMarkdown).not.toHaveBeenCalled();
  });

  it('review 消息进入回合时登记 turn 并撤掉预置 mute', () => {
    const mark = vi.fn();
    const clear = vi.fn();
    const { outbound } = build(undefined, { mark, clear });

    outbound.routeSessionEvent(sid, { type: 'turn/start', data: { turn: 2 } });
    outbound.routeSessionEvent(sid, reviewInput);

    expect(mark).toHaveBeenCalledWith('sess-qq', 2);
    expect(clear).toHaveBeenCalledWith('sess-qq');
  });

  it('review 回合的 turn/end 回填 completed 与错误码', () => {
    const end = vi.fn();
    const { outbound } = build(undefined, { end });

    outbound.routeSessionEvent(sid, { type: 'turn/start', data: { turn: 2 } });
    outbound.routeSessionEvent(sid, {
      type: 'turn/end',
      data: { turn: 2, reason: { kind: 'error', error: { code: 'E_BROKEN', message: 'boom' } } },
    });

    expect(end).toHaveBeenCalledWith('sess-qq', 2, { completed: false, code: 'E_BROKEN' });
  });
});
