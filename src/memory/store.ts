/**
 * 群记忆存储 — 每群一个目录，纯 Markdown，同步读写。
 *
 * 为什么全同步：记忆注入挂在 `systemPrompt.section().text` 上，那是个同步 provider。
 * 文件都很小（KB 级），同步 IO 的代价可以忽略；同步也顺带保证了「读-改-写」不会被
 * 同进程的其它回调插进来，不需要额外的锁。
 *
 * 目录固定在 agent cwd 下（workspace/memory/groups/<hash>/），模型也能用读写工具直接
 * 看到它——工具是主路径，不是唯一路径；绕过工具的改动由写前校验兜底。
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { applyPatch, findUnique, parseEntries, personName, renderEntries, renderEntry, todayKey, type MemoryEntry } from './entries.ts';

/** 可读写的记忆目标 */
export type MemoryTarget = 'profile' | 'person' | 'self' | 'log';

export const MEMORY_TARGETS: readonly MemoryTarget[] = ['profile', 'person', 'self', 'log'];

/** 单文件上限（字符）。注入预算另算，见 budget.ts。 */
export interface MemoryLimits {
  profileMaxChars: number;
  personMaxChars: number;
  entryMaxChars: number;
}

export const DEFAULT_LIMITS: MemoryLimits = {
  profileMaxChars: 1000,
  personMaxChars: 300,
  entryMaxChars: 200,
};

export interface StoreOptions {
  /** agent cwd 下的 memory 根目录 */
  root: string;
  /** 群的稳定标识，只用于选目录，不落盘 */
  groupKey: string;
  limits?: MemoryLimits;
  now?: () => Date;
}

/** 工具返回给模型的统一结果。`ok=false` 时 message 就是给它看的修正指引。 */
export interface MemoryOpResult {
  ok: boolean;
  message: string;
  usage?: string;
  entries?: string[];
  matched?: string[];
  before?: string;
  after?: string;
}

export interface PersonCard {
  readonly tail: string;
  readonly entries: readonly MemoryEntry[];
  /** 文件 mtime，用于「最近更新的人」排序 */
  readonly updatedAt: number;
}

export interface MemorySnapshot {
  readonly profile: readonly MemoryEntry[];
  readonly self: readonly MemoryEntry[];
  readonly people: readonly PersonCard[];
}

function isMissing(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT';
}

/** 群标识 → 目录名。不把 openid 写进路径。 */
export function groupKeyOf(groupOpenid: string): string {
  return createHash('sha256').update(groupOpenid).digest('hex').slice(0, 16);
}

export function memoryRoot(cwd: string): string {
  return resolve(cwd, 'memory');
}

/** 人物尾号只允许安全字符，防路径穿越。 */
const TAIL_PATTERN = /^[0-9a-zA-Z_-]{2,16}$/;

/** 合法尾号（工具层在 read 之前也用它，避免非法尾号被读成「空」）。 */
export function isValidPersonTail(person: string): boolean {
  return TAIL_PATTERN.test(person);
}

/** 禁止写入的内容：指令句会让记忆变成第二个规则来源，隐私信息会变成数据泄漏。 */
const FORBIDDEN_PATTERNS: ReadonlyArray<{ re: RegExp; reason: string }> = [
  // 只拦「命令式」写法（行首祈使，或第二人称命令）。「群规：不许发广告」这种陈述要能过，
  // 否则群规记不下来——那正是群档案最主要的用途之一。
  { re: /^(必须|不许|不准|禁止|以后都|以后你|你应该|你不准)|(你必须|你应该|你不准)/, reason: '规则句式（记忆只存陈述，群规请写成「群主说过…」）' },
  { re: /\b1[3-9]\d{9}\b/, reason: '手机号' },
  { re: /\b[1-9]\d{5}(19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{3}[0-9Xx]\b/, reason: '身份证号' },
  { re: /[\w.+-]+@[\w-]+\.[\w.]+/, reason: '邮箱' },
];

/**
 * 循环剥掉 Markdown 的列表/编号/标题/强调前缀，直到稳定。
 *
 * 只剥一遍不够：`**- 禁止` 剥掉加粗后露出 `- `，而列表那一步已经过去了；
 * `> - 禁止` 也一样。嵌入/换序的前缀是常见的「顺手一写」，不能靠单遍正则。
 */
function stripMarkdownPrefix(line: string): string {
  let text = line.trim();
  for (let pass = 0; pass < 12; pass += 1) {
    const next = text
      // `>>` 是合法嵌套引用，一次吃掉所有层级
      .replace(/^>+[ \t]*/, '')
      .replace(/^[-*+][ \t]+/, '')
      // 全角 `）．、` 也是中文里常见的编号写法
      .replace(/^\d+[.)、）．][ \t]*/, '')
      .replace(/^#{1,6}[ \t]*/, '')
      // 开头的强调对子：`**必须**每天汇报` 也要剥成 `必须每天汇报`，不要求整行闭合
      .replace(/^(\*{1,3}|_{1,3})(.+?)\1/, '$2')
      // 不平衡的强调（`***禁止**`）直接剥掉首尾裸标记
      .replace(/^[*_]+/, '')
      .replace(/[*_]+$/, '')
      .trim();
    if (next === text) break;
    text = next;
  }
  return text;
}

interface Violation {
  reason: string;
  /** 命中的原文片段，用来判断「是不是新增的」——同一行出现两次也算两次 */
  match: string;
}

/**
 * 比较用的归一化 key。
 *
 * 有些 pattern 的跨度会跟着标点变：email 会把尾随的 `.` 吞进去，
 * 于是「在已有邮箱后面加个句号」会被判成新邮箱、误杀合法 patch。
 * 去尾随标点 + 折叠大小写即可。
 */
function violationKey(match: string): string {
  return match.toLowerCase().replace(/[.。,，;；:：!！?？]+$/, '');
}

/** 逐行、逐次匹配；一行里两个手机号就是两条违规。 */
function violations(text: string): Violation[] {
  const found: Violation[] = [];
  for (const line of text.split('\n')) {
    const trimmed = stripMarkdownPrefix(line.trim());
    if (trimmed === '') continue;
    for (const { re, reason } of FORBIDDEN_PATTERNS) {
      const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
      for (const hit of trimmed.matchAll(new RegExp(re.source, flags))) {
        found.push({ reason, match: hit[0] });
      }
    }
  }
  return found;
}

export function forbiddenReasons(text: string): string[] {
  return violations(text).map((violation) => violation.reason);
}

export function forbiddenReason(text: string): string | null {
  return violations(text)[0]?.reason ?? null;
}

/** 校验一条待写入的内容；返回 null 表示通过。 */
export function validateEntry(content: string, entryMaxChars: number): string | null {
  const text = content.trim();
  if (text === '') return '内容不能为空';
  if (text.length > entryMaxChars) return `单条记忆最多 ${entryMaxChars} 字，这条 ${text.length} 字，压缩一下再存`;
  const reason = forbiddenReason(text);
  if (reason !== null) return `拒绝写入：包含${reason}。换一种说法，或者干脆不记。`;
  return null;
}

export class GroupMemoryStore {
  readonly dir: string;
  private readonly limits: MemoryLimits;
  private readonly now: () => Date;

  constructor(options: StoreOptions) {
    this.dir = join(options.root, 'groups', options.groupKey);
    this.limits = options.limits ?? DEFAULT_LIMITS;
    this.now = options.now ?? (() => new Date());
  }

  /** 目录懒创建：没写过记忆的群不落目录。 */
  private ensureDir(path: string): void {
    mkdirSync(path, { recursive: true });
  }

  private fileFor(target: MemoryTarget, person?: string): string {
    const base = this.dir;
    switch (target) {
      case 'profile': return join(base, 'PROFILE.md');
      case 'self': return join(base, 'SELF.md');
      case 'person': {
        if (person === undefined || !TAIL_PATTERN.test(person)) throw new Error('person 需要 4 位尾号');
        return join(base, 'people', `${person}.md`);
      }
      case 'log': return join(base, 'log', `${todayKey(this.now())}.md`);
    }
  }

  /** 读原始文本；文件不存在返回空串，读失败抛出（调用方决定降级还是报错）。 */
  private readRaw(path: string): string {
    try {
      return readFileSync(path, 'utf8');
    } catch (err) {
      if (isMissing(err)) return '';
      throw err;
    }
  }

  /** 原子写：先写临时文件再 rename，读方永远看不到半截文件。 */
  private writeRaw(path: string, text: string): void {
    this.ensureDir(dirname(path));
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, text, 'utf8');
    renameSync(tmp, path);
  }

  private limitFor(target: MemoryTarget): number {
    if (target === 'profile') return this.limits.profileMaxChars;
    if (target === 'person') return this.limits.personMaxChars;
    return this.limits.profileMaxChars;
  }

  /** 读取某个目标的条目；读失败降级为空（注入路径不能因为一个坏文件整段消失）。 */
  read(target: MemoryTarget, person?: string): MemoryEntry[] {
    try {
      return parseEntries(this.readRaw(this.fileFor(target, person)));
    } catch {
      return [];
    }
  }

  /**
   * 写路径的严格读：只有文件不存在才算空，其余错误抛出去。
   *
   * 这不是洁癖：读失败被当成空文件，add 就会用「新内容」覆盖整份记忆。
   * 权限、句柄耗尽、IO 抖动都会走到这里，而 patch/remove 只会回「没找到」，
   * 模型转去 add 就正好触发覆盖。
   */
  private readStrict(target: MemoryTarget, person?: string): MemoryEntry[] {
    return parseEntries(this.readRaw(this.fileFor(target, person)));
  }

  /** 写路径的统一兜底：读失败就不写。 */
  private readForWrite(target: MemoryTarget, person?: string): MemoryEntry[] | undefined {
    try {
      return this.readStrict(target, person);
    } catch {
      return undefined;
    }
  }

  /** 尾号校验放在写入口，避免 fileFor 抛错被 readForWrite 吞成「读取失败」。 */
  private invalidPerson(target: MemoryTarget, person?: string): string | null {
    if (target !== 'person') return null;
    if (person === undefined) return 'target=person 需要传 person（4 位尾号）';
    if (!TAIL_PATTERN.test(person)) return 'person 尾号只能包含字母数字下划线，2-16 位';
    return null;
  }

  /**
   * 注入相关文件的 mtime+size 指纹。用来发现「工具之外的改动」——
   * 手工编辑、模型用 write 直接改，都不会调 invalidate。
   */
  injectionStamp(): string {
    const parts: string[] = [];
    for (const name of ['PROFILE.md', 'SELF.md']) {
      parts.push(`${name}:${this.stampOf(join(this.dir, name))}`);
    }
    try {
      const dir = join(this.dir, 'people');
      for (const name of readdirSync(dir).filter((n) => n.endsWith('.md')).sort()) {
        parts.push(`${name}:${this.stampOf(join(dir, name))}`);
      }
    } catch {
      // 没有 people 目录
    }
    return parts.join('|');
  }

  private stampOf(path: string): string {
    try {
      const stat = statSync(path);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return '0';
    }
  }

  /** 全量快照，供注入层使用。 */
  snapshot(): MemorySnapshot {
    return {
      profile: this.read('profile'),
      self: this.read('self'),
      people: this.readPeople(),
    };
  }

  private readPeople(): PersonCard[] {
    const dir = join(this.dir, 'people');
    let names: string[];
    try {
      names = readdirSync(dir).filter((name) => name.endsWith('.md'));
    } catch {
      return [];
    }
    const cards: PersonCard[] = [];
    for (const name of names) {
      const path = join(dir, name);
      try {
        const entries = parseEntries(readFileSync(path, 'utf8'));
        if (entries.length === 0) continue;
        cards.push({ tail: name.slice(0, -3), entries, updatedAt: statSync(path).mtimeMs });
      } catch {
        // 单个坏文件不影响其它人
      }
    }
    return cards.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** 统一的写入口：上限 → 原子写 → 返回 usage。 */
  private commit(
    target: MemoryTarget,
    person: string | undefined,
    next: MemoryEntry[],
    allowShrink = false,
  ): MemoryOpResult {
    const limit = this.limitFor(target);
    const rendered = renderEntries(next);
    if (rendered.length > limit) {
      // 只有「删/改」能借超限放行：文件可能因为手工编辑或调低上限已经超限，
      // 这时必须还能缩回去，否则记忆变成只读。add 永远不许借这个口子。
      // 比较用渲染后的长度，不用 raw 长度——raw 里的注释/BOM 会被 parse 丢掉。
      const existing = allowShrink ? renderEntries(this.read(target, person)).length : 0;
      const shrinkable = allowShrink && rendered.length < existing;
      if (!shrinkable) {
        const current = this.read(target, person).map(renderEntry);
        return {
          ok: false,
          message: `${target} 会变成 ${rendered.length}/${limit} 字，超了 ${rendered.length - limit} 字。`
            + '请先合并或删掉几条旧的，再加新的（或者把这条写短点）。',
          usage: `${rendered.length}/${limit} 字`,
          entries: current,
        };
      }
    }
    this.writeRaw(this.fileFor(target, person), rendered);
    return { ok: true, message: '已写入', usage: `${rendered.length}/${limit} 字`, entries: next.map(renderEntry) };
  }

  /** 追加一条。 */
  add(target: MemoryTarget, content: string, person?: string): MemoryOpResult {
    const badPerson = this.invalidPerson(target, person);
    if (badPerson !== null) return { ok: false, message: badPerson };
    const invalid = validateEntry(content, this.limits.entryMaxChars);
    if (invalid !== null) return { ok: false, message: invalid };
    const entries = this.readForWrite(target, person);
    if (entries === undefined) {
      return { ok: false, message: '读取记忆失败，已放弃写入以免覆盖原有内容' };
    }
    const next = [...entries, { date: todayKey(this.now()), body: content.trim() }];
    return this.commit(target, person, next);
  }

  /** 在一条记忆里替换唯一子串。 */
  patch(target: MemoryTarget, oldText: string, content: string, person?: string): MemoryOpResult {
    const badPerson = this.invalidPerson(target, person);
    if (badPerson !== null) return { ok: false, message: badPerson };
    const entries = this.readForWrite(target, person);
    if (entries === undefined) {
      return { ok: false, message: '读取记忆失败，已放弃写入以免覆盖原有内容' };
    }
    const match = findUnique(entries, oldText);
    if (match.ambiguous) {
      return { ok: false, message: `old_text 匹配到多条：${match.candidates.map((e) => e.body).join(' / ')}，补上更多字让它唯一` };
    }
    if (match.index === undefined) {
      return { ok: false, message: `没找到包含 "${oldText}" 的记忆。先用 read 或 search 看看实际写的是什么。` };
    }
    const before = entries[match.index];
    if (before === undefined) return { ok: false, message: '内部错误：匹配下标越界' };
    const outcome = applyPatch(before, oldText, content);
    if (!outcome.ok) return { ok: false, message: outcome.error, matched: [before.body] };
    // patch 是 add 之外的另一条写路径，必须过同一套校验。不能只校验新片段：
    // 「138001」+ patch「38000」能拼出手机号。改为比较改动前后的禁止项**计数**——
    // 只看第一个 reason 时，文件里已有手机号就会把新加的规则句盖住。
    // 按「命中片段」做多重集比较：同一条里已有手机号时，把它换成另一个手机号
    // 也算新增违规（只比 reason 标签会漏掉）。key 要归一化，否则改个标点就误判。
    const beforeCount = new Map<string, number>();
    for (const violation of violations(before.body)) {
      const key = violationKey(violation.match);
      beforeCount.set(key, (beforeCount.get(key) ?? 0) + 1);
    }
    const introduced = violations(outcome.entry.body).find((violation) => {
      const key = violationKey(violation.match);
      const remaining = beforeCount.get(key) ?? 0;
      if (remaining > 0) {
        beforeCount.set(key, remaining - 1);
        return false;
      }
      return true;
    });
    if (introduced !== undefined) {
      return {
        ok: false,
        message: `拒绝写入：改动后包含${introduced.reason}。换一种说法，或者干脆不记。`,
        matched: [before.body],
      };
    }
    if (outcome.entry.body.length > this.limits.entryMaxChars) {
      return {
        ok: false,
        message: `这一条会变成 ${outcome.entry.body.length} 字，超过单条上限 ${this.limits.entryMaxChars} 字。`,
        matched: [before.body],
      };
    }
    const next = entries.slice();
    next[match.index] = outcome.entry;
    const result = this.commit(target, person, next, true);
    return { ...result, before: before.body, after: outcome.entry.body };
  }

  /** 删掉包含 old_text 的整条。 */
  remove(target: MemoryTarget, oldText: string, person?: string): MemoryOpResult {
    const badPerson = this.invalidPerson(target, person);
    if (badPerson !== null) return { ok: false, message: badPerson };
    const entries = this.readForWrite(target, person);
    if (entries === undefined) {
      return { ok: false, message: '读取记忆失败，已放弃写入以免覆盖原有内容' };
    }
    const match = findUnique(entries, oldText);
    if (match.ambiguous) {
      return { ok: false, message: `old_text 匹配到多条：${match.candidates.map((e) => e.body).join(' / ')}，补上更多字让它唯一` };
    }
    if (match.index === undefined) {
      return { ok: false, message: `没找到包含 "${oldText}" 的记忆。先用 read 或 search 看看实际写的是什么。` };
    }
    const removed = entries[match.index];
    const next = entries.filter((_, index) => index !== match.index);
    const result = this.commit(target, person, next, true);
    return { ...result, before: removed?.body };
  }

  /** 追加当天日记。日记不注入、不计预算，门槛可以低。 */
  appendLog(content: string): MemoryOpResult {
    const text = content.trim();
    if (text === '') return { ok: false, message: '内容不能为空' };
    const path = this.fileFor('log');
    this.ensureDir(dirname(path));
    appendFileSync(path, renderEntry({ date: todayKey(this.now()), body: text }) + '\n', 'utf8');
    return { ok: true, message: '已记到今天的日记' };
  }

  /** 关键词检索：记忆文件都在 KB 级，线性扫足够，不引索引。 */
  search(query: string, days?: number): Array<{ file: string; date: string; text: string }> {
    const needle = query.trim().toLowerCase();
    if (needle === '') return [];
    const cutoff = days === undefined ? 0 : Date.now() - days * 24 * 60 * 60 * 1000;
    const hits: Array<{ file: string; date: string; text: string }> = [];
    for (const [file, entries] of this.allFiles()) {
      for (const entry of entries) {
        if (cutoff > 0 && Date.parse(entry.date) < cutoff) continue;
        if (`${entry.date} ${entry.body}`.toLowerCase().includes(needle)) {
          hits.push({ file, date: entry.date, text: entry.body });
        }
        if (hits.length >= 30) return hits;
      }
    }
    return hits;
  }

  /** 所有记忆文件（供 search / list）。 */
  private allFiles(): Array<[string, MemoryEntry[]]> {
    const out: Array<[string, MemoryEntry[]]> = [];
    for (const name of ['PROFILE.md', 'SELF.md']) {
      const path = join(this.dir, name);
      if (existsSync(path)) out.push([name, parseEntries(this.readRaw(path))]);
    }
    for (const card of this.readPeople()) out.push([`people/${card.tail}.md`, [...card.entries]]);
    const logDir = join(this.dir, 'log');
    try {
      for (const name of readdirSync(logDir).filter((n) => n.endsWith('.md')).sort().reverse().slice(0, 30)) {
        out.push([`log/${name}`, parseEntries(this.readRaw(join(logDir, name)))]);
      }
    } catch {
      // 没有日记目录
    }
    return out;
  }

  /**
   * 列出文件与条数。人物卡额外带昵称——文件名只有尾号，模型光看
   * `people/030E.md` 不知道是谁，没法完成「列人 → 认人 → 查详情」。
   */
  list(): Array<{ file: string; lines: number; name?: string }> {
    return this.allFiles().map(([file, entries]) => ({
      file,
      lines: entries.length,
      name: file.startsWith('people/') ? personName(entries[0]?.body ?? '') : undefined,
    }));
  }
}
