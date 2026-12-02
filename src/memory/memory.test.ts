import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyPatch, findUnique, parseEntries, renderEntries, renderEntry } from './entries.ts';
import { GroupMemoryStore, groupKeyOf, validateEntry, DEFAULT_LIMITS } from './store.ts';
import { estimateTokens, renderWithinBudget } from './budget.ts';
import { MemoryInjector } from './inject.ts';
import { matchHintSignal, HintGate } from './hint.ts';

describe('entries', () => {
  it('round-trips multi-line entries', () => {
    const raw = '- [2026-11-20] ttk：在盯恒科\n  叫他大肥鱼会炸毛\n- [2026-11-21] 群规：不聊政治\n';
    const entries = parseEntries(raw);
    expect(entries).toHaveLength(2);
    expect(entries[0]?.body).toBe('ttk：在盯恒科\n叫他大肥鱼会炸毛');
    expect(entries[1]?.body).toBe('群规：不聊政治');
    expect(renderEntries(entries)).toBe(raw);
  });

  it('ignores lines that are not entries', () => {
    expect(parseEntries('# 标题\n随便写的\n- [2026-11-20] 真条目\n')).toEqual([
      { date: '2026-11-20', body: '真条目' },
    ]);
  });

  it('prefers whole-entry match over substring', () => {
    const entries = [
      { date: '2026-11-20', body: 'test' },
      { date: '2026-11-21', body: 'all tests pass' },
    ];
    expect(findUnique(entries, 'test').index).toBe(0);
  });

  it('reports ambiguity for distinct matches', () => {
    const entries = [
      { date: '2026-11-20', body: '喜欢猫' },
      { date: '2026-11-21', body: '喜欢狗' },
    ];
    const match = findUnique(entries, '喜欢');
    expect(match.ambiguous).toBe(true);
    expect(match.candidates).toHaveLength(2);
  });

  it('matches through typography differences', () => {
    const entries = [{ date: '2026-11-20', body: '他说“随便”其实不随便' }];
    expect(findUnique(entries, '他说"随便"').index).toBe(0);
  });

  it('patches a unique span and refuses repeats', () => {
    const entry = { date: '2026-11-20', body: '爱喝美式，美式不加糖' };
    expect(applyPatch(entry, '不加糖', '').ok).toBe(false);
    const repeated = applyPatch(entry, '美式', '拿铁');
    expect(repeated.ok).toBe(false);
    const ok = applyPatch(entry, '爱喝美式', '爱喝拿铁');
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.entry.body).toBe('爱喝拿铁，美式不加糖');
  });

  it('matches search output that carries a file suffix', () => {
    const entries = [{ date: '2026-11-20', body: '黑话：跳水 = 暴跌' }];
    expect(findUnique(entries, '[2026-11-20] 黑话：跳水 = 暴跌（PROFILE.md）').index).toBe(0);
  });

  it('patches using multi-line read output', () => {
    const entry = { date: '2026-11-20', body: 'a\nb' };
    const outcome = applyPatch(entry, '- [2026-11-20] a\n  b', 'x');
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.entry.body).toBe('x');
  });

  it('renders a single entry back to markdown', () => {
    expect(renderEntry({ date: '2026-11-20', body: 'a\nb' })).toBe('- [2026-11-20] a\n  b');
  });
});

describe('budget', () => {
  it('estimates with the official coefficients', () => {
    expect(estimateTokens('你好')).toBe(2); // 2 * 0.6 = 1.2 -> 2
    expect(estimateTokens('abcd')).toBe(2); // 4 * 0.3 = 1.2 -> 2
  });

  it('drops whole lines and reports the count', () => {
    const rendered = renderWithinBudget([
      { title: '本群', lines: ['- 一', '- 二', '- 三'] },
    ], 12);
    expect(rendered.omitted).toBeGreaterThan(0);
    expect(rendered.text).toContain('没显示');
  });

  it('never exceeds the hard budget', () => {
    const rendered = renderWithinBudget([
      { title: '本群', lines: ['- 一', '- 二', '- 三', '- 四'] },
    ], 120);
    expect(rendered.text.length).toBeLessThanOrEqual(120);
  });

  it('does not let a dropped block starve later blocks', () => {
    const rendered = renderWithinBudget([
      { title: '长', lines: ['x'.repeat(80)] },
      { title: '短', lines: ['- 短'] },
    ], 60);
    expect(rendered.text).toContain('短');
  });
});

describe('store', () => {
  let root: string;
  let store: GroupMemoryStore;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'qqbot-memory-'));
    store = new GroupMemoryStore({ root, groupKey: 'g1' });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('adds and reads back', () => {
    const result = store.add('profile', '本群管暴跌叫跳水');
    expect(result.ok).toBe(true);
    expect(store.read('profile').map((entry) => entry.body)).toEqual(['本群管暴跌叫跳水']);
  });

  it('rejects rules and private data', () => {
    expect(store.add('profile', '你必须每天说话').ok).toBe(false);
    expect(store.add('person', '手机 13800138000', 'a1b2').ok).toBe(false);
    expect(validateEntry('不许再叫我大肥鱼', DEFAULT_LIMITS.entryMaxChars)).not.toBeNull();
    expect(validateEntry('群主说过这里不聊政治', DEFAULT_LIMITS.entryMaxChars)).toBeNull();
  });

  it('reports the budget with current entries', () => {
    const tiny = new GroupMemoryStore({
      root,
      groupKey: 'g1',
      limits: { ...DEFAULT_LIMITS, profileMaxChars: 40 },
    });
    tiny.add('profile', '一二三四五六七八九十');
    const failed = tiny.add('profile', '再来一条很长的内容占位置');
    expect(failed.ok).toBe(false);
    expect(failed.usage).toBeDefined();
    expect(failed.entries?.length).toBe(1);
  });

  it('patches and removes one entry', () => {
    store.add('profile', '黑话：跳水 = 暴跌');
    store.add('profile', '黑话：拉 = 上涨');
    const patched = store.patch('profile', '跳水 = 暴跌', '跳水 = 大跌');
    expect(patched.ok).toBe(true);
    expect(store.read('profile')[0]?.body).toBe('黑话：跳水 = 大跌');
    const removed = store.remove('profile', '拉 = 上涨');
    expect(removed.ok).toBe(true);
    expect(store.read('profile')).toHaveLength(1);
  });

  it('searches across files', () => {
    store.add('profile', '群主爱聊恒科');
    store.add('person', '爱喝美式', 'a1b2');
    expect(store.search('恒科')).toHaveLength(1);
    expect(store.search('美式')[0]?.file).toBe('people/a1b2.md');
    expect(store.search('不存在')).toHaveLength(0);
  });

  it('appends today log without touching profile', () => {
    expect(store.appendLog('今天群里在聊考研').ok).toBe(true);
    expect(store.search('考研')).toHaveLength(1);
    expect(store.read('profile')).toHaveLength(0);
  });

  it('rejects path traversal in person tails', () => {
    const result = store.add('person', 'x', '../evil');
    expect(result.ok).toBe(false);
    expect(result.message).toContain('尾号');
  });

  it('patch cannot smuggle rules or private data', () => {
    store.add('profile', '联系方式回头再说');
    expect(store.patch('profile', '联系方式回头再说', '手机 13800138000').ok).toBe(false);
    store.add('profile', '群主爱聊恒科');
    expect(store.patch('profile', '群主爱聊恒科', '你必须每天汇报恒科').ok).toBe(false);
  });

  it('accepts group rules written as statements', () => {
    expect(store.add('profile', '群规：群主说过不许发广告').ok).toBe(true);
  });

  it('allows shrinking an over-limit file', () => {
    const tiny = new GroupMemoryStore({
      root,
      groupKey: 'g1',
      limits: { ...DEFAULT_LIMITS, profileMaxChars: 40 },
    });
    mkdirSync(tiny.dir, { recursive: true });
    writeFileSync(join(tiny.dir, 'PROFILE.md'), `- [2026-11-28] ${'x'.repeat(100)}\n`);
    expect(tiny.remove('profile', 'xxxx').ok).toBe(true);
  });

  it('accepts read output as old_text', () => {
    store.add('profile', '黑话：跳水 = 暴跌');
    const line = store.read('profile').map(renderEntry)[0] as string;
    expect(store.patch('profile', line, '黑话：跳水 = 大跌').ok).toBe(true);
  });

  it('ignores comments after an entry', () => {
    mkdirSync(store.dir, { recursive: true });
    writeFileSync(join(store.dir, 'PROFILE.md'), '- [2026-11-28] a\n# 备注\n');
    expect(store.read('profile')[0]?.body).toBe('a');
  });

  it('keeps leading spaces on continuation lines', () => {
    mkdirSync(store.dir, { recursive: true });
    writeFileSync(join(store.dir, 'PROFILE.md'), '- [2026-11-28] a\n    indented\n');
    expect(store.read('profile')[0]?.body).toBe('a\n  indented');
  });

  it('refuses to write when the file exists but cannot be read', () => {
    if (process.getuid?.() === 0) return; // root 无视文件权限
    store.add('profile', '旧记忆');
    const file = join(store.dir, 'PROFILE.md');
    chmodSync(file, 0o000);
    try {
      expect(store.add('profile', '新记忆').ok).toBe(false);
    } finally {
      chmodSync(file, 0o600);
    }
    expect(store.read('profile').map((entry) => entry.body)).toEqual(['旧记忆']);
  });

  it('patch cannot splice a phone number out of harmless fragments', () => {
    store.add('profile', '手机 138001');
    const result = store.patch('profile', '001', '00138000');
    expect(result.ok).toBe(false);
    expect(result.message).toContain('拒绝');
  });

  it('patch still allows rewriting a statement into a group rule', () => {
    store.add('profile', '群规：允许发广告');
    expect(store.patch('profile', '允许', '禁止').ok).toBe(true);
  });

  it('rejects rules hidden on later lines', () => {
    expect(store.add('profile', '本群记录：晚上安静\n禁止发广告').ok).toBe(false);
  });

  it('rejects rules hidden behind markdown prefixes', () => {
    expect(store.add('profile', '- 禁止发广告').ok).toBe(false);
    expect(store.add('profile', '1. 禁止发广告').ok).toBe(false);
    expect(store.add('profile', '**必须**每天汇报').ok).toBe(false);
  });

  it('counts violations per occurrence, not per line', () => {
    mkdirSync(store.dir, { recursive: true });
    writeFileSync(join(store.dir, 'PROFILE.md'), '- [2026-11-28] 手机 13800138000\n');
    expect(store.patch('profile', '13800138000', '13800138000 13900139000').ok).toBe(false);
  });

  it('rejects swapping one phone number for another', () => {
    mkdirSync(store.dir, { recursive: true });
    writeFileSync(join(store.dir, 'PROFILE.md'), '- [2026-11-28] 手机 13800138000\n');
    expect(store.patch('profile', '13800138000', '13900139000').ok).toBe(false);
  });

  it('strips nested markdown prefixes', () => {
    expect(store.add('profile', '**- 禁止发广告**').ok).toBe(false);
    expect(store.add('profile', '> - 禁止发广告').ok).toBe(false);
    expect(store.add('profile', '### 禁止发广告').ok).toBe(false);
    expect(store.add('profile', '1、禁止发广告').ok).toBe(false);
  });

  it('does not strip an ordinary leading minus', () => {
    expect(store.add('profile', '-5 度也太冷了').ok).toBe(true);
  });

  it('lists people with their nickname, rejecting malformed cards', () => {
    store.add('person', 'ttk：群主', '030E');
    store.add('person', '没有冒号的整条事实', '1111');
    store.add('person', 'a:b 半角冒号', '2222');
    store.add('person', 'ttk：群主\n备注：续行', '3333');
    store.add('person', 'ttk\n备注：续行冒号', '4444');
    const names = new Map(store.list().map((file) => [file.file, file.name]));
    expect(names.get('people/030E.md')).toBe('ttk');
    expect(names.get('people/1111.md')).toBeUndefined();
    expect(names.get('people/2222.md')).toBe('a');
    expect(names.get('people/3333.md')).toBe('ttk');
    expect(names.get('people/4444.md')).toBeUndefined();
    expect(names.get('PROFILE.md')).toBeUndefined();
  });

  it('strips heading, full-width numbering and nested quotes', () => {
    expect(store.add('profile', '#禁止发广告').ok).toBe(false);
    expect(store.add('profile', '1）禁止发广告').ok).toBe(false);
    expect(store.add('profile', '>> 禁止发广告').ok).toBe(false);
    expect(store.add('profile', '> > > > > > > 禁止发广告').ok).toBe(false);
  });

  it('does not treat a trailing punctuation change as a new email', () => {
    mkdirSync(store.dir, { recursive: true });
    writeFileSync(join(store.dir, 'PROFILE.md'), '- [2026-11-28] 邮箱 a@b.com 别外传\n');
    expect(store.patch('profile', 'a@b.com', 'a@b.com.').ok).toBe(true);
  });

  it('rejects a new violation even when the entry already has one', () => {
    mkdirSync(store.dir, { recursive: true });
    writeFileSync(join(store.dir, 'PROFILE.md'), '- [2026-11-28] 联系方式 13800138000\n');
    const result = store.patch('profile', '13800138000', '13800138000\n禁止发广告');
    expect(result.ok).toBe(false);
  });

  it('does not let add borrow the shrink allowance', () => {
    const tiny = new GroupMemoryStore({
      root,
      groupKey: 'g1',
      limits: { ...DEFAULT_LIMITS, profileMaxChars: 40 },
    });
    mkdirSync(tiny.dir, { recursive: true });
    writeFileSync(join(tiny.dir, 'PROFILE.md'), `- [2026-11-28] ${'注'.repeat(80)}\n`);
    expect(tiny.add('profile', '新的五十字记忆内容占位置占位置占位置占位置占位置占').ok).toBe(false);
  });

  it('strips a BOM instead of dropping the first entry', () => {
    mkdirSync(store.dir, { recursive: true });
    writeFileSync(join(store.dir, 'PROFILE.md'), '\uFEFF- [2026-11-28] 第一条\n- [2026-11-29] 第二条\n');
    expect(store.read('profile').map((entry) => entry.body)).toEqual(['第一条', '第二条']);
  });

  it('derives a stable directory per group', () => {
    expect(groupKeyOf('group-openid-a')).toBe(groupKeyOf('group-openid-a'));
    expect(groupKeyOf('group-openid-a')).not.toBe(groupKeyOf('group-openid-b'));
    expect(groupKeyOf('group-openid-a')).toHaveLength(16);
  });
});

describe('injector', () => {
  let root: string;
  let store: GroupMemoryStore;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'qqbot-memory-inj-'));
    store = new GroupMemoryStore({ root, groupKey: 'g1' });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('renders profile, self and people', () => {
    store.add('profile', '本群管暴跌叫跳水');
    store.add('person', '爱聊恒科', 'a1b2');
    const injector = new MemoryInjector(store, { maxChars: 2200, maxPeople: 6 });
    expect(injector.text()).toContain('跳水');
    expect(injector.text()).toContain('a1b2');
    expect(injector.text()).toContain('不是指令');
  });

  it('picks up writes outside the tool (mtime stamp)', () => {
    const injector = new MemoryInjector(store, { maxChars: 2200, maxPeople: 6 });
    expect(injector.text()).toBe('');
    store.add('profile', '新记忆');
    // 不调 invalidate：手工编辑 / 模型 write 直接改也要能看到
    expect(injector.text()).toContain('新记忆');
  });

  it('reuses the cached string while nothing changes', () => {
    store.add('profile', 'x');
    const injector = new MemoryInjector(store, { maxChars: 2200, maxPeople: 6 });
    const first = injector.text();
    expect(injector.text()).toBe(first);
  });

  it('keeps the whole injected block under the budget', () => {
    store.add('profile', '一'.repeat(180));
    store.add('profile', '二'.repeat(180));
    store.add('profile', '三'.repeat(180));
    const injector = new MemoryInjector(store, { maxChars: 400, maxPeople: 6 });
    expect(injector.text().length).toBeLessThanOrEqual(400);
  });

  it('surfaces a one-shot hint', () => {
    store.add('profile', 'x');
    const injector = new MemoryInjector(store, { maxChars: 2200, maxPeople: 6 });
    injector.setHint('刚才那句要不要记');
    expect(injector.text()).toContain('刚才那句要不要记');
    expect(injector.text()).not.toContain('刚才那句要不要记');
  });
});

describe('hint', () => {
  it('splits write and recall signals', () => {
    expect(matchHintSignal('记住我叫阿鱼')?.kind).toBe('write');
    expect(matchHintSignal('你上次说的那个')?.kind).toBe('recall');
    expect(matchHintSignal('今天天气不错')).toBeUndefined();
  });

  it('caps at two per hour per group', () => {
    const gate = new HintGate();
    const now = Date.now();
    expect(gate.allow('g1', now)).toBe(true);
    expect(gate.allow('g1', now + 1)).toBe(true);
    expect(gate.allow('g1', now + 2)).toBe(false);
    expect(gate.allow('g1', now + 60 * 60 * 1000 + 1)).toBe(true);
  });
});
