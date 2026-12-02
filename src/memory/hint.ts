/**
 * 「刚才那句可能有值得记/查的东西」的保守提示。
 *
 * 不做每轮提醒，也不做 LLM 判断：只认几个明确信号，每群每小时最多两次。
 * 分两类：
 * - write：有人让人记、自我介绍、立约定、下禁令 → 提示可以存
 * - recall：有人问「上次/之前/你说过」 → 提示先查再答
 *
 * 记忆稀疏本身符合人设——全知反而假；所以宁可漏，不刷屏。
 */
export type HintKind = 'write' | 'recall';

export interface HintSignal {
  readonly kind: HintKind;
  readonly text: string;
}

const WRITE_SIGNALS: ReadonlyArray<RegExp> = [
  /记住|记一下|别忘了|别忘/,
  /我叫|叫我|我是|我的名字/,
  /说好|约定|答应|下次|以后要/,
  /不许|不准|别再|不要再说/,
];

const RECALL_SIGNALS: ReadonlyArray<RegExp> = [
  /上次|之前|以前|那天|前面说|刚说|说过/,
  /还记得|记得吗|记不记得/,
];

const WRITE_HINT = '（刚才那句可能值得记，要记就 memory add；不记也行，别每句都存。）';
const RECALL_HINT = '（他在问以前的事：先 memory search 再答，别编。搜索用当时的具体词——人名、话题，别用「那个事」。）';

/** 最长提示的长度，注入层按它预留预算——写死数字改文案时会破。 */
export const MAX_HINT_CHARS = Math.max(WRITE_HINT.length, RECALL_HINT.length);

const MAX_PER_HOUR = 2;

/** 命中信号时返回提示，否则 undefined。recall 优先于 write：问旧事时先查，而不是先写。 */
export function matchHintSignal(text: string): HintSignal | undefined {
  const trimmed = text.trim();
  if (trimmed.length < 4) return undefined;
  if (RECALL_SIGNALS.some((re) => re.test(trimmed))) return { kind: 'recall', text: RECALL_HINT };
  if (WRITE_SIGNALS.some((re) => re.test(trimmed))) return { kind: 'write', text: WRITE_HINT };
  return undefined;
}

/** 每群每小时最多两次提示（滚动小时窗口）。 */
export class HintGate {
  private readonly windowStart = new Map<string, number>();
  private readonly count = new Map<string, number>();

  /** 返回 true 表示这次可以提示。 */
  allow(groupKey: string, now: number = Date.now()): boolean {
    const start = this.windowStart.get(groupKey);
    if (start === undefined || now - start >= 60 * 60 * 1000) {
      this.windowStart.set(groupKey, now);
      this.count.set(groupKey, 1);
      return true;
    }
    const used = this.count.get(groupKey) ?? 0;
    if (used >= MAX_PER_HOUR) return false;
    this.count.set(groupKey, used + 1);
    return true;
  }
}
