/**
 * 起草出来的断言过不过「判别力」这几关 —— 从 `draft.ts` 搬出来（单函数 194 行 / 文件 399 行）。
 *
 * 这一段是**纯规则，一次模型都不调、一次评测都不跑**，而它周围全是 await：起草（花模型）、
 * 红跑、绿跑。夹在中间时，读者要判断「这条断言为什么被拒」得跳过三次 I/O；搬出来之后
 * 这段可以单独读懂、单独测。
 *
 * 五道关的顺序是**成本与可解释性**排的，不是随手写的：
 *
 * 1. **占位符化**（对模板行）/ **剥抄补丁**：这两步是「改」不是「拒」——机械能做的修正
 *    不该再花一次模型调用让人回来返工；
 * 2. **空 / 超量**：没有断言，或断言多到红绿双跑必然碰巧；
 * 3. **去重**：一字不差已经写在用例里的，不需要再写一遍；
 * 4. **形状**：omission 的正确判据是状态断言，全是 contains 等于没测它；
 * 5. **行绑定**：占位符化之后仍然写死某一行的话，换一行就永远红。
 *
 * 拒绝理由一律**说清下一步该写什么**（「请写世界变成什么，不要写补丁要求模型说哪句话」），
 * 因为读到这句话的是下一轮的模型 —— 只说「不合格」等于让它再猜一次。
 */

import type { EvalCase } from '../../evals/types.js';
import type { FailureKind } from '../types.js';
import {
  assertionKindsOf,
  dropPatchCopy,
  redundancyProblem,
  shapeProblem,
  withEffectFallback,
} from './draft-shape.js';
import { placeholderize, rowSpecificProblem, type VariantFacts } from './draft-variants.js';

export interface VetInput {
  readonly kind: FailureKind;
  /** 模型交回来的原始断言（还没补 omission 兜底、还没占位符化） */
  readonly drawn: readonly string[];
  /** 修复前那次运行的失败原文 —— omission 的兜底断言由它生成 */
  readonly failures: readonly string[];
  /** 参数化模板的事实；`undefined` = 这条用例不是模板 */
  readonly facts: VariantFacts | undefined;
  /** 模板的主键列名；只有 `facts !== undefined` 时有意义 */
  readonly templateKey: string | undefined;
  /** 这份补丁的修前 / 修后正文 —— 用来剥掉「复述补丁措辞」的断言 */
  readonly fix: { readonly before: string; readonly after: string };
  readonly base: EvalCase;
  readonly maxAssertions: number;
}

export type VetResult =
  | {
      readonly ok: true;
      readonly assertions: readonly string[];
      /** 断言类目（进旁的记录与提示词）；形状检查用的就是它 */
      readonly shape: Record<string, number>;
      /** 两句「改过什么」的说明，拼在判定结论后面；没改过就是空串 */
      readonly notes: string;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      /** 拒的时候也已经改过的那部分断言 —— 记录里要留下「本来长什么样」 */
      readonly assertions: readonly string[];
    };

export function vetAssertions(input: VetInput): VetResult {
  const { kind, facts, templateKey, base, maxAssertions } = input;

  // omission 的状态断言由**失败句子**补（`withEffectFallback`）：路径与期望值都是用例
  // 自己声明过的，模型漏写它时不该把整份草稿判死 —— 少了这条，这份草稿测的就不是
  // 「世界变没变」，而那是这类失败的全部内容。
  let assertions: readonly string[] = withEffectFallback(kind, input.drawn, input.failures);

  let placeholderNote = '';
  let copyNote = '';

  // 参数化模板：把这一行的具体值换成 {{列}}，而不是拒掉整份草稿。
  // `expenses.A-201.status=pending` 与 `expenses.{{id}}.status=pending` 在这一行上等价，
  // 后者才对所有行成立 —— 机械可做的替换不该再花一次模型调用让人回来改
  if (facts !== undefined && templateKey !== undefined) {
    const fixed = placeholderize(assertions, facts, templateKey);
    if (fixed.replaced.length > 0) {
      assertions = fixed.assertions;
      placeholderNote = `；断言里的 ${fixed.replaced
        .map((r) => `${r.from} → ${r.to}`)
        .join('、')} 已按模板列名占位符化`;
    }
  }

  // 抄补丁：判据里出现「只有这份补丁才有的措辞」⇒ 剥掉，剩下的才是业务判据。
  // 红绿双跑证明不了「换个正确修法这条断言还成立」，所以这一步不能交给它。
  const copy = dropPatchCopy(assertions, input.fix);
  if (copy.dropped.length > 0) {
    assertions = copy.kept;
    copyNote = `；剥掉了 ${copy.dropped.length} 条抄补丁的断言（${copy.dropped
      .map((d) => `「${d.token}」只在这份补丁的措辞里出现`)
      .join('、')}）—— 它们测的是补丁怎么写，不是业务怎么做`;
  }

  const reject = (reason: string): VetResult => ({ ok: false, reason, assertions });

  if (assertions.length === 0) {
    return reject(
      `写出来的断言全在复述这次补丁的措辞${copyNote}。判据要能换个正确修法也成立：` +
        '请写「世界变成什么」「哪个工具带着哪个参数落地」，不要写补丁要求模型说哪句话',
    );
  }
  if (assertions.length > maxAssertions) {
    return reject(
      `起草了 ${assertions.length} 条断言，超过上限 ${maxAssertions} —— 断言越多，红绿越可能是碰巧`,
    );
  }
  // 去重第二段（C3）：这几条是不是已经一字不差地写在用例里了
  const redundant = redundancyProblem(assertions, base);
  if (redundant !== undefined) return reject(redundant);
  // 判据形状（C4）：omission 的正确判据是状态断言，全 contains 等于没测它
  const shape = assertionKindsOf(assertions);
  const wrongShape = shapeProblem(kind, assertions);
  if (wrongShape !== undefined) return reject(wrongShape);
  // 参数化模板多一条：占位符化之后仍然写死的话才拒（那种断言换一行就永远红）
  const rowSpecific =
    facts === undefined || templateKey === undefined
      ? undefined
      : rowSpecificProblem(assertions, facts, templateKey);
  if (rowSpecific !== undefined) return reject(rowSpecific);

  return { ok: true, assertions, shape, notes: `${placeholderNote}${copyNote}` };
}
