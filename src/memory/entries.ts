/**
 * 记忆条目 — 解析、渲染、匹配。
 *
 * 一条记忆就是 Markdown 里的一行：`- [YYYY-MM-DD] 正文`，多行正文用两空格缩进续写。
 * 用行而不是自由段落，是为了能逐条淘汰、逐条检索、逐条审计；日期写在条目里而不是
 * 注入块头部，注入内容才不会每轮都变（prefix cache）。
 *
 * 匹配逻辑参考 Hermes 的 memory_tool_store.py：模型复述 old_text 时几乎不可能逐字节
 * 一致（弯引号变直引号、破折号变 -、换行变字面 \\n），所以先做折叠再比。
 */

/** 条目行前缀：`- [2026-11-20] ` */
const ENTRY_HEAD = /^- \[(\d{4}-\d{2}-\d{2})\] /;

/** 一条记忆。`body` 不含日期前缀，可含换行（续行缩进在渲染时统一加）。 */
export interface MemoryEntry {
  readonly date: string;
  readonly body: string;
}

/** 渲染一条记忆为 Markdown 行（续行缩进两格）。 */
export function renderEntry(entry: MemoryEntry): string {
  const lines = entry.body.split('\n');
  const head = `- [${entry.date}] ${lines[0] ?? ''}`;
  // 不去前导空格：续行可能本来就带缩进，trimStart 会让往返丢字符
  const rest = lines.slice(1).map((line) => `  ${line}`);
  return [head, ...rest].join('\n');
}

/** 渲染整份文件。空列表渲染为空串（不写空文件）。 */
export function renderEntries(entries: readonly MemoryEntry[]): string {
  return entries.length === 0 ? '' : entries.map(renderEntry).join('\n') + '\n';
}

/**
 * 解析整份文件。不是条目开头的行（历史遗留的自由文本、注释）会被忽略——
 * 宁可丢一行，也不要把整份文件解析成一条超长记忆。
 */
export function parseEntries(raw: string): MemoryEntry[] {
  const entries: MemoryEntry[] = [];
  let current: { date: string; lines: string[] } | undefined;

  const flush = (): void => {
    if (current === undefined) return;
    const body = current.lines.join('\n').trimEnd();
    if (body.trim() !== '') entries.push({ date: current.date, body });
    current = undefined;
  };

  // BOM 会让第一条永远匹配不上，整份文件读成空；CRLF 会让 body 里留下 \r
  for (const line of raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n')) {
    const match = ENTRY_HEAD.exec(line);
    if (match !== null) {
      flush();
      current = { date: match[1] ?? '', lines: [line.slice(match[0].length)] };
      continue;
    }
    if (current === undefined) continue;
    // 续行只认「恰好两格缩进」。其它行（注释、标题、分隔线）显式忽略：
    // 宁可丢一行手工注释，也不要把「# 备注」吸进上一条记忆再注入 system prompt。
    if (/^ {2}/.test(line)) current.lines.push(line.slice(2));
  }
  flush();
  return entries;
}

/** 折叠排版差异（引号 / 破折号 / 空白 / 字面 \\n），用于容错匹配。 */
const MATCH_FOLD: Record<string, string> = {
  '“': '"', '”': '"', '‘': "'", '’': "'",
  '—': '-', '–': '-', '－': '-',
  '（': '(', '）': ')',
  '：': ':', '；': ';', '，': ',',
  '。': '.',
};

export function normalizeForMatch(text: string): string {
  let out = '';
  for (const ch of text) out += MATCH_FOLD[ch] ?? ch;
  return out.replace(/\\n/g, ' ').replace(/\s+/g, ' ').trim();
}

/** 某条记忆的完整可匹配文本（日期 + 正文）。 */
function searchable(entry: MemoryEntry): string {
  return `[${entry.date}] ${entry.body}`;
}

/**
 * 剥掉 read/search 输出里的装饰前缀，让「照抄工具输出」也能命中。
 *
 * `memory read` 返回的是 `- [2026-11-20] 正文`，模型最自然的用法就是把它整行当
 * old_text；匹配却只认正文，于是必报「没找到」。
 */
function stripDecorations(text: string): string {
  return text
    .trim()
    .replace(/^-\s+/, '')
    .replace(/^\[\d{4}-\d{2}-\d{2}\]\s*/, '')
    // search 输出带「（PROFILE.md）」这种文件后缀
    .replace(/（[^（）]*\.md）$/, '')
    .trim();
}

/** 匹配结果。`ambiguous` 为 true 时 `index` 为 undefined。 */
export interface MatchResult {
  index?: number;
  ambiguous: boolean;
  /** 模糊命中的候选（给模型看，避免它反复重试同一个词）。 */
  candidates: MemoryEntry[];
}

/**
 * 定位唯一一条记忆：整条精确匹配优先于子串匹配（`remove('test')` 不该命中
 * `...tests pass...` 那条），多个不同条目命中则判歧义。
 */
export function findUnique(entries: readonly MemoryEntry[], oldText: string): MatchResult {
  const needle = stripDecorations(oldText);
  if (needle === '') return { ambiguous: false, candidates: [] };

  const exact = entries.map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => entry.body === needle || searchable(entry) === needle);
  const pool = exact.length > 0
    ? exact
    : entries.map((entry, index) => ({ entry, index }))
      .filter(({ entry }) => searchable(entry).includes(needle));

  const fuzzy = pool.length === 0
    ? entries.map((entry, index) => ({ entry, index }))
      .filter(({ entry }) => normalizeForMatch(searchable(entry)).includes(normalizeForMatch(needle)))
    : pool;

  const uniqueBodies = new Set(fuzzy.map(({ entry }) => entry.body));
  if (uniqueBodies.size > 1) {
    return { ambiguous: true, candidates: fuzzy.map(({ entry }) => entry).slice(0, 5) };
  }
  const hit = fuzzy[0];
  return hit === undefined ? { ambiguous: false, candidates: [] } : { index: hit.index, ambiguous: false, candidates: [] };
}

/** span 在文本里出现的次数（含重叠）。 */
function occurrences(text: string, span: string): number {
  if (span === '') return 0;
  let count = 0;
  for (let i = 0; i + span.length <= text.length; i += 1) {
    if (text.startsWith(span, i)) count += 1;
  }
  return count;
}

/** patch 的结果：成功给新条目，失败给可直接返回给模型的原因。 */
export type PatchOutcome = { ok: true; entry: MemoryEntry } | { ok: false; error: string };

/**
 * 在一条记忆内部替换一段唯一子串，条目其余部分保留。
 * span 出现多次时拒绝——模型的 old_text 不够具体，让它加长比猜它想改哪处安全。
 */
export function applyPatch(entry: MemoryEntry, oldText: string, newText: string): PatchOutcome {
  const raw = stripDecorations(oldText);
  if (raw === '') return { ok: false, error: 'old_text 不能为空' };
  if (newText.trim() === '') {
    return { ok: false, error: 'new_text 不能为空；要删掉整条请用 remove，要删其中一段请把 old_text 扩到包含它' };
  }
  // 多行 old_text 来自 read 输出时会带两格续行缩进，body 里不一定有；两种都试
  const spans = raw.includes('\n') ? [raw, raw.replace(/\n {2}/g, '\n')] : [raw];
  let lastError = `old_text "${raw}" 没有逐字出现在这一条里（可能是引号或空白差异），请照抄原文`;
  for (const span of spans) {
    if (occurrences(entry.body, span) > 1) {
      return { ok: false, error: `old_text "${span}" 在这一条里出现了多次，补上前后文让它唯一` };
    }
    if (!entry.body.includes(span)) continue;
    const body = entry.body.replace(span, newText.trim());
    if (body === entry.body) return { ok: false, error: '这次 patch 没有改变任何内容' };
    return { ok: true, entry: { date: entry.date, body } };
  }
  return { ok: false, error: lastError };
}

/**
 * 从人物卡正文提取「昵称：事实」里的昵称。
 *
 * 三条约束都来自真实踩坑：只取首行（多行 body 会把换行带进 list 输出）、
 * 只认前 12 个字符（没有冒号时整条事实会被当成昵称）、冒号前后都容忍半角。
 */
export function personName(body: string): string | undefined {
  const firstLine = body.split('\n')[0] ?? '';
  const index = firstLine.search(/[：:]/);
  if (index <= 0 || index > 12) return undefined;
  const name = firstLine.slice(0, index).trim();
  return name === '' ? undefined : name;
}

/** 今天（宿主本地时区）的 YYYY-MM-DD。 */
export function todayKey(now: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
