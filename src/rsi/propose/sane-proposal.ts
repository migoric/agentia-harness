import { HarnessError } from '../../errors.js';
import type { BlameRef } from '../detect/blame.js';
import type { FailureMode } from '../types.js';
import { BLAME_PAD_GROWTH } from './blame-prompt.js';
import { maxAfterChars } from './propose-prompt.js';

/**
 * 提案的**机器判据**（与 `propose.ts` 拆开，因为它一条都不需要模型）。
 *
 * 这两件事都是「提案本身就是坏的」，跑一遍评测才发现要花掉整整一轮的钱：
 * 空正文、没改动、扩到三倍、把 frontmatter 一起交上来。四条都在调模型之后、
 * 跑评测之前判 —— 它们的共同点是**可以立刻证伪**。
 */

/** 模型习惯包 ``` 围栏；剥掉它，否则正文里会混进 Markdown 代码块标记 */
export function stripFence(text: string): string {
  const m = /^```[a-zA-Z]*\n([\s\S]*?)\n```$/.exec(text.trim());
  return (m?.[1] ?? text).trim();
}

/**
 * 归因已经指出病根时的**净增上限**（定义在 `propose-prompt.ts`，与提示词同一处）。
 *
 * 平时允许到三倍（`maxAfterChars`），因为「短正文多写几句把要求说清」是合法修法。
 * 但一旦有了病根证据，大幅扩张就成了另一回事：定位到的那句明摆着说反了，修它
 * 是改一个词的事；此时还要把正文撑大，多半是在**绕开它**而不是修它。
 *
 * 25% 这个数来自真机：`rsi-warehouse` 那次绕开病根的补丁净增 **160%**（230 → 600 字），
 * 而同一份资产上真正的修法（把「首选新元」改成带时效条件的首选）净增 0 字。
 * 两者之间留一个数量级的余量，避免误伤「顺手补一句例外」的正当改动。
 */

export function assertSaneProposal(
  mode: FailureMode,
  before: string,
  after: string,
  target: string,
  blame?: BlameRef | undefined,
): void {
  if (after.trim() === '') {
    throw new HarnessError('rsi.no_signal', `提案把 ${target} 改成空正文（模式 ${mode.id}）`);
  }
  if (after.trim() === before.trim()) {
    throw new HarnessError('rsi.no_signal', `提案没有实际改动 ${target}（模式 ${mode.id}）`);
  }
  const limit = maxAfterChars(before);
  if (after.trim().length > limit) {
    throw new HarnessError(
      'rsi.no_signal',
      `提案把 ${target} 扩张到 ${after.trim().length} 字（原文 ${before.trim().length}，上限 ${limit}）` +
        ' —— 超出这个量级几乎总是模型在复述任务而非改进',
    );
  }
  if (after.trimStart().startsWith('---')) {
    throw new HarnessError('rsi.no_signal', `提案把 frontmatter 一起输出了（${target}）`);
  }
  assertBlameAddressed(before, after, target, blame);
}

/**
 * 病根没被改到，却把正文撑大了 —— 直接拒，别去花评测的钱。
 *
 * 这是「修好」与「改对」的分界。一个典型形状（真机 2026-12-02）：失败是「该用晨光却
 * 用了新元」，技能正文写着「首选新元商贸」；提案改的却是主 agent 的提示词，塞进
 * 七步核对流程，让模型每次都去询价、自己发现新元三天才到。用例确实绿了 —— 但那条错
 * 规则还在，下一个遇到它的场景会照样错，而且每一轮都多烧 47% 的 token。
 *
 * 判据只认两件事，都能机械核对：
 * 1. 补丁**碰没碰到**病根（改的就是那份资产，且那句已被改掉、或期望值已经被写进去）；
 * 2. 正文**涨没涨**超过 `BLAME_PAD_GROWTH`。
 *
 * 只碰其中一个不算：改对了病根就可以随便加解释，绕开病根但把别处压得更短也不算
 * 「加流程」（那可能是另一种修法，留给门去判）。
 */
function assertBlameAddressed(
  before: string,
  after: string,
  target: string,
  blame: BlameRef | undefined,
): void {
  if (blame === undefined) return;

  /*
   * 数值型病根：无条件要求改在病根那份资产上。
   *
   * 这里**不看净增**，与下面那条不同。原因在真机上：第五个陌生工程的绕开型补丁
   * 净增是 **−2.3%**（它在 agent 里重写公式，同时删了几句流程话），按涨幅判它完全
   * 合法 —— 可它做的事是在上层重写一遍口径，并加一句「政策返回的条款与均价口径
   * 不一致时一律以均价口径为准」，把那份技能里的错数就地冻结成死资产。
   *
   * 数字与字面量的差别在这儿：字面量错可以靠「加条件」在别处补救（下面那条允许），
   * 而**数值口径只能定义一次**。定义两次就是两份真相，谁先读到谁算数。所以数值失败
   * 只有一种正当修法：改定义它的那份技能。
   */
  if (blame.numeric === true) {
    if (blame.target === target) return;
    throw new HarnessError(
      'rsi.no_signal',
      `失败是数值不符（算出来 ${blame.actual}，用例要 ${blame.expected}），口径由 ` +
        `${blame.target} 里的常量与公式决定。这一稿改的是 ${target} —— 在上层重写一遍口径` +
        `只能盖住它：那份文件里的错数还在，换个场景照样算错，而且从此两份规则并存、` +
        `谁先被读到谁算数。请直接改 ${blame.target}`,
    );
  }

  const grew = after.trim().length > before.trim().length * (1 + BLAME_PAD_GROWTH);
  if (!grew) return;
  /*
   * 「碰到病根」有两条路，都是正当修法：
   * - 改掉那句（原文不再逐字存在）；
   * - **给它补上期望值**（那一句照留，另起一句写「X 赶不上时效就改用 Y」）。
   *
   * 第二条不能漏：真机复跑里模型正是这么修的 —— 它保留「首选新元商贸」，另加一句
   * 时效条件，净增 49%。只看「原文还在不在」会把这条正确修法判成绕开病根。
   * 判据因此改成「病根那份资产里，现在能不能读到期望值」。
   */
  const touched =
    blame.target === target && (!after.includes(blame.quote) || after.includes(blame.expected));
  if (touched) return;
  const where = blame.target === target ? `${target} 里那句` : `${blame.target} 里那句`;
  throw new HarnessError(
    'rsi.no_signal',
    `归因已经指出病根在 ${where}：「${blame.quote}」—— 用例要 "${blame.expected}"，` +
      `正文却写着 "${blame.actual}"。这一稿改的是 ${target}，净增 ` +
      `${(((after.trim().length - before.trim().length) / before.trim().length) * 100).toFixed(0)}%，` +
      '而那句一个字都没动 —— 这是绕开病根压症状（典型是加一串流程），不是修它。' +
      `要么直接改那句，要么把改动压到 ${Math.round(BLAME_PAD_GROWTH * 100)}% 以内`,
  );
}
