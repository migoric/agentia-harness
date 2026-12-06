import { BROKEN_STOP_REASONS } from '../../run/trace/stop-reason.js';
import type { CaseResult } from '../types.js';

/**
 * 「这次运行没跑成」与「跑了但没做对」—— 一条判据，三个读者。
 *
 * 此前的两个地方各自把这件事写了一遍，而两处的结论互相矛盾：
 *
 * - `rsi/verify/regress.ts` 知道「全部用例都是 error ⇒ 这不是回归」，但它只在
 *   **全部**都崩时才承认，一条用例崩一半照样算进通过率；
 * - `rsi/detect/attribute.ts` 把 stopReason 非正常收尾一律归成 `stop_abnormal`，
 *   于是「端点 401」与「模型没给结论」进了同一个提案池 —— 前者的正确处置是修环境，
 *   而它被派去改提示词，改完还得再花一轮评测钱证明「还是不行」。
 *
 * 同一个事实在两处得出相反的处置，根子是**没有一把尺子**。这个文件就是那把尺子：
 * 它只回答一个问题 —— *这一次运行，机器交付出结果了吗？*
 *
 * 三条刻意的边界：
 *
 * 1. **只认收尾原因，不认失败文案**。`run 抛出` 之类的文本会带「（1/3 次）」后缀，
 *    而一条既有抛出又有断言失败的用例，两句话同时存在 —— 按文本判会把真实的答错
 *    也扫进「工程故障」，那等于给一条该修的失败开后门。收尾原因没有这种歧义。
 * 2. **只有三个值**：`error`（引擎报错）、`threw`（harness 自己接住的异常）、
 *    `timeout`。`aborted` / `suspended` / `refusal` 都是**跑成了的一次运行**
 *    （用户取消、等审批、模型拒答），它们的修法可能落在资产上，不该在这里被豁免。
 *    清单本体在 `run/trace/stop-reason.ts` 的 `BROKEN_STOP_REASONS` —— 措辞是这里的，
 *    名单是全仓唯一的（抖动账本与回归监测读同一份）。
 * 3. **缺席不等于 0**。老报告没有 `brokenSamples`，多采样时无从得知崩了几次 ——
 *    按 0 读（维持原来的口径），而不是按「已知的收尾原因猜一个数」。见
 *    `brokenSamplesOf` 的三段注释。
 */

/** 这一次运行是不是压根没跑成（见文件头的三条边界） */
export function isBrokenStopReason(reason: string | undefined): boolean {
  return reason !== undefined && BROKEN_STOP_REASONS.has(reason);
}

/**
 * 这条用例的 N 次采样里有几次没跑成。
 *
 * 三态，与报告里的其它读数同一套纪律：
 * - 字段有值 ⇒ 用它（新报告一定写，包括 `0` —— 「确认一次都没崩」与「不知道」不是
 *   一回事，后者会让门退回不排除，前者才是我们想要的读数）；
 * - 字段缺席 + 没有 `samples` ⇒ 单次采样（或老报告）。此时 `stopReason` 就是那
 *   唯一一次运行的收尾方式，按它判；
 * - 字段缺席 + 有 `samples` ⇒ **老的多采样报告**。`stopReason` 只记了代表样本
 *   （失败优先），从它推不出「崩了几次」—— 猜一个数会让同一份历史报告在新旧两版
 *   harness 上得出不同的通过率。按 0 读，并在文档里写明这条口径的边界。
 */
export function brokenSamplesOf(c: CaseResult): number {
  if (c.brokenSamples !== undefined) return Math.max(0, Math.min(c.brokenSamples, c.samples ?? 1));
  if (c.samples === undefined) return isBrokenStopReason(c.stopReason) ? 1 : 0;
  return 0;
}

/**
 * 一次运行**真跑成的**采样数 —— 判据的分母。
 *
 * `undefined` = 拿不到逐样本结构（没有 `samples`），调用方必须自己决定退回什么口径。
 * 返回 `0` 是一个有意义的答案（这条用例的所有采样都没跑成），它与 `undefined`
 * 的区别正是「知道它一次没成」与「不知道跑了几次」。
 */
export function validSamplesOf(c: CaseResult): number | undefined {
  const total = c.samples;
  if (total === undefined) return isBrokenStopReason(c.stopReason) ? 0 : undefined;
  return Math.max(0, total - brokenSamplesOf(c));
}

/**
 * 这条用例在所有采样里都没跑成 —— 「没有读数」，不是「读数是失败」。
 *
 * 只在有逐样本结构时成立：单次采样的老报告里，一次 `error` 就是它全部的读数，
 * 把它判成「无从比较」会让每一份历史报告都无法比对（那是把口径改宽，不是改对）。
 */
export function unmeasuredOf(c: CaseResult): boolean {
  const valid = validSamplesOf(c);
  return valid !== undefined && c.samples !== undefined && valid === 0;
}

/**
 * **门**用的「这条用例过了吗」—— 过半判定按**跑成的采样**算，不按发起过的算。
 *
 * 与 `CaseResult.passed` 刻意不同，而不是去改那个字段：报告里的布尔回答「这次跑分
 * 里这条用例过了吗」，它按全部尝试算（一次崩掉的尝试确实没有通过）；而门的布尔
 * 回答的是另一个问题 —— 「这份资产在这条用例上，是不是比之前差了」。后者把
 * 「端点崩了两次」算进去，就会得出「候选把 a 改坏了」这种具体但不成立的结论
 * （3 次采样里 1 过 2 崩 ⇒ `passed: false` ⇒ 一条假回归）。
 *
 * 三条口径：
 * - 没有逐样本结构 ⇒ 用报告里的布尔（老报告 / 单次采样，行为不变）；
 * - 一次都没跑成 ⇒ `false`（没有读数不能当「过」，但调用方会先用 `unmeasuredOf` 拒判）；
 * - 其余 ⇒ `passedSamples * 2 >= 有效样本数`，与 `sample.ts` 同一个过半规则。
 */
export function passedValid(c: CaseResult): boolean {
  const valid = validSamplesOf(c);
  if (valid === undefined) return c.passed;
  if (valid === 0) return false;
  return (c.passedSamples ?? (c.passed ? 1 : 0)) * 2 >= valid;
}
