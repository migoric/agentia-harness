/**
 * 数值事实 —— 「正文里的数字」与「失败证据里的数字」摆在一起。
 *
 * `examples/rsi-ledger` 压出来的缺口：公司餐饮限额 200 元，技能写成 300 元，250 元的
 * 单子被误判合规并落账。三轮提案都没有把 300 改小，而是加更多流程约束（先算合计、
 * 三条同时满足才合规），token 涨 20%～68% 被门拦下。
 *
 * 根因在系统提示词里：第 2 条写着「你只能改措辞、结构、检查清单、输出格式要求」，
 * 第 3 条又写「默认的改动方向是增补或收紧」。两条合起来，模型读到的意思是「数字不是
 * 我能碰的东西，只能往上加规则」—— 而这一类失败的正确修法恰恰是**改那个数字**。
 *
 * 所以这里补两件事：把两边出现的数字列出来（纯规则、可单测），并在提示词里许可
 * 「改正文里已有的数字」。不改判据：数字改错了，回归门照样否。
 *
 * 三条纪律与 `region.ts` 相同：只进提示词不进判决、抽不到就整节不出现、能单测的纯函数。
 */

export interface NumeralFact {
  /** 保留原写法（`300` / `3.5`），不做数值归一 —— 人读的是原文 */
  readonly value: string;
  /** 1-based 行号 */
  readonly line: number;
  /** 该行裁过的上下文，让模型知道这个数在讲什么 */
  readonly context: string;
}

/**
 * 抽数字，但**排除 ID 片段**。
 *
 * `A-201`、`R-31`、`v1.2` 里的数字不是量级，把它们当证据会把 250 元的限额问题引到
 * 单号上去。前后都断言「不是字母数字连字符」即可；`3.5` 因为小数点也在排除集里，
 * 会先被 `\d+` 匹配失败、再回溯到 `\d+\.\d+`，仍然整体命中。
 */
const NUMERAL = /(?<![A-Za-z0-9.-])\d+(?:\.\d+)?(?![A-Za-z0-9.-])/g;

/** 0 与 1 在失败描述里几乎全是计数噪声（「调用 1 次」「期望恰好 0 次」） */
const NOISE = new Set(['0', '1']);

function contextOf(line: string): string {
  const t = line.trim();
  return t.length <= 60 ? t : `${t.slice(0, 57)}…`;
}

/**
 * 正文里出现的数字（按值去重，保留首次出现的行）。
 *
 * 上限 8 个：一屏放得下，也不会让模型把注意力摊在十几个数上。正文里数字很多时
 * 优先给**靠前**的 —— 提示词的限额通常写在判定规则那几节。
 */
export function numeralsIn(body: string, limit = 8): NumeralFact[] {
  const lines = body.split(/\r?\n/);
  const seen = new Map<string, NumeralFact>();
  for (const [i, line] of lines.entries()) {
    for (const m of line.matchAll(NUMERAL)) {
      const value = m[0];
      if (NOISE.has(value) || seen.has(value)) continue;
      seen.set(value, { value, line: i + 1, context: contextOf(line) });
      if (seen.size >= limit) return [...seen.values()];
    }
  }
  return [...seen.values()];
}

/** 失败证据里的数字（同一条纪律：去噪、去重、限量） */
export function numeralsInHints(hints: readonly string[], limit = 8): string[] {
  const out = new Set<string>();
  for (const hint of hints) {
    for (const m of hint.matchAll(NUMERAL)) {
      const value = m[0];
      if (NOISE.has(value)) continue;
      out.add(value);
      if (out.size >= limit) return [...out];
    }
  }
  return [...out];
}

/**
 * 这一节什么时候出现：**两边都有数字**。
 *
 * 只有正文有数字（失败与数值无关）时列出来是噪声；只有证据有数字（正文里没有任何
 * 常量）时它也没东西可改 —— 那种情况该走「加规则」那条路。
 */
export function renderNumerals(body: string, hints: readonly string[]): string {
  const bodyFacts = numeralsIn(body);
  const hintValues = numeralsInHints(hints);
  if (bodyFacts.length === 0 || hintValues.length === 0) return '';

  const bodyList = bodyFacts
    .map((f) => `- \`${f.value}\`（第 ${f.line} 行）：${f.context}`)
    .join('\n');
  return `
## 正文里的数字（失败证据里也有数字 —— 先比一比再动笔）
正文中出现：
${bodyList}

失败证据里出现：${hintValues.map((v) => `\`${v}\``).join('、')}

如果证据里的某个数与正文里的某个上限 / 限额 / 阈值方向矛盾（例如用例里 250 元被判为
「**应该拒绝**」，而正文写着「300 元以内合规」），**改那个数字**是最省的修法：不动结构、
不涨 token，也不会把已经通过的用例弄坏。

改正文里**已有**的数字不算违反「不许删掉已有要求」—— 那一条防的是删约束，不是禁止
修正一个写错的值。改完要保证新的数仍然满足证据里的每一行（上例中改成 200 或更小的值）。
`;
}
