/**
 * 注入预算 — 字符为准，token 只做展示。
 *
 * 用字符的理由：结果是确定的（同样的记忆永远算出同样的预算，不会因为分词器版本变动
 * 而抖动），而且零依赖。换算按 DeepSeek 官方系数（中文 0.6、其他 0.3 token/字符），
 * 只用于给人和模型一个尺度，不参与任何截断判断。
 */

/** 官方估算系数：1 个中文字符 ≈ 0.6 token，1 个其他字符 ≈ 0.3 token。 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if ((code >= 0x2e80 && code <= 0x9fff) || (code >= 0x3000 && code <= 0x303f) || (code >= 0xff00 && code <= 0xffef)) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk * 0.6 + other * 0.3);
}

/** 一组待注入的块，按顺序填预算。 */
export interface InjectBlock {
  readonly title: string;
  readonly lines: readonly string[];
}

export interface InjectRender {
  readonly text: string;
  /** 因为预算被丢掉的行数 */
  readonly omitted: number;
}

/**
 * 按顺序把块填进预算。整行丢弃而不是截断半行——半行记忆比没有更危险。
 * 超预算时末尾留一句提示，让模型知道还有东西没显示、可以用 search 找。
 */
/** 末尾「还有 N 行没显示」那句的预留，约 30 字。 */
const FOOTER_RESERVE = 40;

export function renderWithinBudget(
  blocks: readonly InjectBlock[],
  maxChars: number,
  reserve = 0,
): InjectRender {
  const parts: string[] = [];
  let omitted = 0;
  let used = 0;
  // reserve 是外部已经占掉的（标题、guide、hint），footer 自己也要留位置
  const limit = Math.max(0, maxChars - reserve - FOOTER_RESERVE);

  for (const block of blocks) {
    if (block.lines.length === 0) continue;
    const header = `[${block.title}]`;
    const start = used;
    let headerKept = false;
    const kept: string[] = [];
    for (const line of [header, ...block.lines]) {
      if (used + line.length + 1 > limit) {
        omitted += 1;
        continue;
      }
      if (line === header) headerKept = true;
      kept.push(line);
      used += line.length + 1;
    }
    // 标题没放进去、或只剩标题没有内容，就整块丢掉并归还预算。
    // 否则会出现「没有标题的裸行」拼进上一块。
    if (headerKept && kept.length > 1) parts.push(kept.join('\n'));
    else {
      used = start;
      omitted += 1;
    }
  }

  if (omitted > 0) parts.push(`（还有 ${omitted} 行没显示，用 memory search 查）`);
  return { text: parts.join('\n\n'), omitted };
}
