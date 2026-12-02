import type { WorkspacePaths } from '../../config/index.js';
import { changeHunks } from '../record/diff-hunks.js';
import { readJournal } from '../record/journal.js';
import { readLedger } from '../record/ledger.js';

/**
 * 「这个资产上**成立过**的改动」—— 账本回灌的正向那一半。
 *
 * 已有的回灌只有教训（`lessonsOf`：验过没兑现 / 采纳后回滚），它告诉提案器「别再这样」。
 * 负样本能挡住重复的坏方向，但挡不住一个更常见的问题：模型不知道**什么样的改动在这份
 * 正文里曾经有效**，于是每一轮都从零开始猜措辞。真机上的表现是「提议改得对，但改法
 * 与这份正文既有的写法不搭」—— 每次都要多花一轮评测才收回来。
 *
 * 只取 `realized`：兑现了预测**且**留出集放行。`dropped` 刻意排除 —— 那种改动方向是
 * 对的但没落盘（预算 / 单变量），把它当成「成立过」会让提示词里出现一份资产从未有过的
 * 写法，而模型会以为那就是现状。
 *
 * 只给**片段**（`changeHunks`）而不是整份 before/after：整份正文会诱导它做「在旧稿上
 * 微调」，那正是最容易过拟合的改法；而片段说的是「改了哪里、怎么改」，与「现在这份
 * 正文长什么样」无关。
 */
export interface SuccessEntry {
  readonly proposalId: string;
  readonly target: string;
  /** 当时写的预测（兑现过的那句） */
  readonly prediction: string | undefined;
  /** 改动片段（`-` 旧 / `+` 新，`…` 表示跳过未变的行） */
  readonly diff: string;
}

/** 全局取几条：这是提示词预算，不是性能开关 —— 挤占的是失败证据的篇幅 */
export const SUCCESSES_LIMIT = 3;

/** 同一个资产最多给几段：三段以上的「历史改法」会把这次失败挤到提示词后半截 */
export const SUCCESSES_PER_TARGET = 2;

/**
 * 读账本里的成功改动，最近的在前。
 *
 * 三条过滤都是**事实性**的，不是口味：
 * - journal 里没有这条记录 ⇒ 无从取 before/after（dry-run 的「本会采纳」属于这种），跳过；
 * - 正文没变（只拧了 frontmatter 旋钮）⇒ 没有片段可给，跳过；
 * - **同一 `proposalId` 后来又回滚了** ⇒ 跳过。账本是 append-only 的，一次「采纳→回滚」
 *   会留下两条记录，而 `realized` 只看当初那次的 gate 结论 —— 不按 id 排除，这笔已撤掉的
 *   改动会同时出现在两段提示词里：教训段说「别再这样」，成功段说「这样行过」。
 *   真机上是这样暴露的（2026-12-01 复跑）：账本第一条 realized 已在 5 分钟后人工回滚，
 *   下一轮仍报「参考了 2 段成立过的改动」，其中一段正是被撤掉的那条。
 *
 * 跳过后不补齐到 `limit`：宁可给两条真的，也不要凑数把不相关的塞进提示词。
 */
export function successesOf(config: WorkspacePaths, limit = SUCCESSES_LIMIT): SuccessEntry[] {
  const ledger = readLedger(config);
  // 回滚过的提案一律不再算「成立过」，不管它当初的 gate 结论多好
  const reverted = new Set(ledger.filter((e) => e.outcome === 'reverted').map((e) => e.proposalId));
  const realized = ledger.filter((e) => e.outcome === 'realized' && !reverted.has(e.proposalId));
  if (realized.length === 0) return [];
  const journal = new Map(readJournal(config).map((e) => [e.proposalId, e]));
  const out: SuccessEntry[] = [];
  for (const entry of [...realized].sort((a, b) => b.at - a.at)) {
    if (out.length >= limit) break;
    const j = journal.get(entry.proposalId);
    if (j === undefined) continue;
    const diff = changeHunks(j.before, j.after);
    if (diff === '') continue;
    out.push({
      proposalId: entry.proposalId,
      target: entry.target,
      prediction: entry.prediction,
      diff,
    });
  }
  return out;
}

/**
 * 提示词里那一段。
 *
 * 三条约束必须写在**正文里**（只写在代码注释里等于没有）：不照抄原句（每份正文不同）、
 * 不搬用片段里的客户数据（本仓提示词里栽过一次：改写时把「不要搬用客户的数字」弄丢了）、
 * 以及「与这次失败无关就别硬套」—— 最后一条是为了压住最贵的失败方式：为了让历史片段
 * 派上用场而顺手改一处无关的小节，然后被回归门整条否决。
 */
export function renderSuccesses(entries: readonly SuccessEntry[]): string {
  if (entries.length === 0) return '';
  const blocks = entries
    .map(
      (e) =>
        `### 改到 ${e.target}${e.prediction === undefined ? '' : `（当时预测：${e.prediction}）`}\n` +
        `\`\`\`\n${e.diff}\n\`\`\``,
    )
    .join('\n\n');
  return `## 这个资产上成立过的改动（真机验证过、已写进资产）
下面每一段都是一次**成功的**改写：\`-\` 是改前、\`+\` 是改后，\`…\` 表示中间没变的行。
它们证明过「这种改法能让失败消失，且没有弄坏其它用例」。

- 只借鉴**改法**（往哪里补、把什么收紧、按什么顺序要求），不要照抄原句 —— 每份正文都不一样；
- 不要搬用片段里的客户名、订单号、金额、日期：那些是那一次的现场，不是这次的；
- 与这次失败无关就**不要硬套**：为了让历史片段派上用场而顺手改一处无关小节，会被回归门整条否决。

${blocks}
`;
}
