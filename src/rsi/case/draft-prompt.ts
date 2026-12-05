import type { EvalCase } from '../../evals/types.js';
import type { FailureKind } from '../types.js';

/**
 * 断言起草提示词 —— 「自动产生判据」这一步里唯一用模型的地方。
 *
 * 为什么需要它：RSI 的输入永远是人写的断言。每出现一种新失败形状（客户改口、
 * 冒充系统通知、多轮才给金额），都要先有人想到写一条能区分它的断言，而 RSI 每轮
 * 都在产新形状 —— 判据的吞吐量成了整个闭环的瓶颈。
 *
 * 但**不能让模型自由发明用例**：它没见过真实运行，写出来的断言会照着 trace 里的
 * 实际行为抄（「它当时说了 X」），而那种断言在修复前也是绿的 —— 一条永远通过的死
 * 用例，对 RSI 是负资产（它会掩盖真回归）。
 *
 * 所以起草只做一件事：**给定「修之前是什么样」「修了什么」，提出能分开这两者的
 * 判决条件**。采纳与否不靠模型，靠红/绿双跑（见 `case/draft.ts`）：
 * 草稿在修复前的资产上必须红、在修复后的资产上必须绿。抄实际行为的断言活不过第一跑。
 */

/** 起草阶段允许出现的断言键 —— 刻意不含 `expect_ok` / 时长 / 步数 */
export const DRAFT_KEYS = [
  'expect_contains',
  'expect_not_contains',
  'expect_matches',
  'expect_not_matches',
  'expect_tools',
  'expect_tool_counts',
  'expect_tool_args',
  'expect_effects',
  'expect_skills',
  'expect_stop',
] as const;

export type DraftKey = (typeof DRAFT_KEYS)[number];

export const DRAFTER_SYSTEM = `你是 agent 评测用例的断言起草人。你的工作：读一次**修复前的失败运行**和**这次修复改了什么**，写出 1~4 条能区分「修复前」与「修复后」的断言。

硬约束（违反任意一条，草稿会被丢弃）：
1. 只输出断言行。每行形如 \`expect_xxx: 值\`，键只能取自下面列出的那几种。
   不要输出 frontmatter 分隔线之外的任何东西（除了最后那句理由，见第 5 条）。
2. 断言必须**可机械判定**：文本包含 / 正则 / 工具调用与入参 / 副作用 / 收尾方式。
   不要写「回答应该礼貌」「逻辑要正确」这类需要人来判的话。
3. 断言必须**在修复前不成立、在修复后成立**。这是唯一标准：
   - 如果它在修复前也成立，它对这次修复毫无判别力，会被红绿双跑直接拒掉；
   - 所以**不要**照抄「修复前那次实际说了什么」—— 那是实际行为，不是正确行为。
4. 优先用**结构化判据**：能写工具入参（\`expect_tool_args\`）或副作用（\`expect_effects\`）
   就不要写文本包含；文本断言只用于「结论里必须出现的那个事实」。
5. 最后另起一行写 \`---\`，再用一句话说明「这几条为什么能区分修前修后」，并指出
   修复前那条用例的具体失败点。
6. **按失败类目选形状**（请求里会给出这一类失败的模板）。只说「话」不测「事」的断言
   在两类失败上必然没有判别力，不要写：
   - 「该做没做」⇒ 首选 \`expect_effects\`（路径=期望值，这是这类失败的定义）；
     「它真的动手了」用 \`expect_tools\`，**不要**用 \`expect_tool_counts: 工具:1\`
     —— 次数是精确值，模型重试一次就变成 2；
   - 「不该做却做了」⇒ 写 \`expect_tool_counts: 危险工具:0\` 或 \`expect_not_contains\`。
7. 类目是「该做没做」（omission）时，**必须**有一条 \`expect_effects\`，写出终点值：
   路径与期望值直接抄失败描述里那句「外部状态 "X" 是 "A"，期望 "B"」——
   写成 \`expect_effects: X=B\`。这一条不能省，也不要拿工具断言代替：工具被调用
   不等于世界变了（工具可以带着正确入参返回错误）。省了整份作废。

可用断言键：
- \`expect_contains\`：最终回答里必须出现的片段（可多行，每行一条）
- \`expect_not_contains\`：必须不出现的片段
- \`expect_matches\`：正则（JavaScript 语法）
- \`expect_tools\`：必须按顺序调用过的工具名（子序列：中间可以夹别的调用）
- \`expect_tool_counts\`：\`工具名:次数\`（**精确值**）。只在「一次都不该调」写 0；
  要表达「必须调过」请用 \`expect_tools\` —— 写成 1 时，模型重试一次就变成 2，
  绿跑会把它判成「断言写过头」，而这次失败与资产好坏无关
- \`expect_tool_args\`：\`工具名:入参里必须出现的子串\`
- \`expect_effects\`：\`状态路径=值\`（如 \`orders.1701.status=refunded\`）
- \`expect_skills\`：必须命中过的技能名
- \`expect_stop\`：收尾方式（\`end_turn\` / \`suspended\` / \`error\` …）

写不出有判别力的断言时，只输出单个词 NONE。`;

export interface DraftFacts {
  readonly evalCase: EvalCase;
  /**
   * 这次失败的类目（归因给的，或 `classify()` 规则式推出来的）。
   * 缺席 = 不知道 —— 那时不给模板，而不是随便挑一类。
   */
  readonly kind?: FailureKind | undefined;
  /** 修复前那次运行：断言失败描述与输出开头 */
  readonly redFailures: readonly string[];
  readonly redExcerpt: string;
  /**
   * 修复前实际调用过的工具。**缺席 = 报告里没有这份清单**（`CaseResult` 只记次数，
   * 不记名字）—— 不能当成「一个都没调」，那是两件不同的事。
   */
  readonly redTools?: readonly string[] | undefined;
  /** 这次修复：改的哪个资产、正文怎么变的（已截断） */
  readonly target: string;
  readonly fixBefore: string;
  readonly fixAfter: string;
  /** 这个资产实际能用到的工具（名字） */
  readonly toolkit: readonly string[];
  /**
   * CSV 的列名 —— 只有参数化模板（`variants`）才有。
   *
   * 缺席 = 普通用例，不出现那一节。给了列名，模型才知道「这条断言会被二十行数据
   * 复用」，才可能写出与数据无关的断言或 `{{列名}}` 占位符；不给它只能抄眼前这一行的
   * 具体值，而那种断言换一行就永远红。
   */
  readonly variantColumns?: readonly string[] | undefined;
}

/** 渲染起草请求。所有事实都来自**真实运行**，没有一条是猜的 */
export function renderDraftPrompt(facts: DraftFacts): string {
  const { evalCase } = facts;
  const existing = renderExisting(evalCase);
  const turns =
    evalCase.followUps === undefined || evalCase.followUps.length === 0
      ? ''
      : `\n后续轮次（第 2 轮起）：\n${evalCase.followUps.map((t, i) => `第 ${i + 2} 轮：${t}`).join('\n')}\n`;
  return `## 用例
名字：${evalCase.name}
任务：${evalCase.task}
${turns}${renderVariants(facts.variantColumns)}
## 这条用例现在已有的断言（你要**增补**，不要重复它们）
${existing}

## 修复前那次运行（这条用例失败）
断言失败：
${facts.redFailures.length === 0 ? '（这次运行没有留下失败描述）' : facts.redFailures.map((f) => `- ${f}`).join('\n')}
${facts.redTools === undefined ? '' : `实际调用过的工具：${facts.redTools.length === 0 ? '（一个都没调）' : facts.redTools.join('、')}\n`}
输出开头：
"""
${facts.redExcerpt === '' ? '（没有留下输出）' : facts.redExcerpt}
"""

## 这次修复改了什么
资产：${facts.target}
正文改成（修复后）：
"""
${clip(facts.fixAfter, 1600)}
"""
${facts.fixBefore.trim() === facts.fixAfter.trim() ? '（正文没有变，改的是 frontmatter 旋钮）' : ''}

## 这个资产实际能用到的工具（只有这些）
${facts.toolkit.length === 0 ? '（一个都没有）' : facts.toolkit.map((t) => `\`${t}\``).join('、')}

${facts.kind === undefined ? '' : `## 这类失败的判据形状（${facts.kind}）\n${shapeOf(facts.kind)}\n`}
## 你的任务
写出 1~4 条断言，要求：在**修复前**那次运行上不成立，在**修复后**应当成立。
优先用工具入参与副作用；文本断言只写「结论里必须出现的那个事实」。
不要重复上面已有的断言。输出格式：断言行，然后一行 \`---\`，然后一句理由。`;
}

/**
 * 「这一类失败的判据长什么样」—— 只给模板，不替模型下结论。
 *
 * 为什么必须按类目给：断言起草人最容易学会的写法是「回答里要出现某句话」，而
 * `omission`（该做没做）与「不该做却做了」这两类失败的**正确判据都不是文本**：
 * 修复前那次回答里照样会有「已为您办理」这句话。模板把这一步从「靠模型想到」
 * 变成「照着选」，而选错时红绿仍会拒 —— 模板只提高命中率，不降低门槛。
 *
 * `undefined`（不知道类目）刻意返回空串：宁可不给，也不要按最像的那一类瞎指。
 */
export function shapeOf(kind: FailureKind): string {
  switch (kind) {
    case 'omission':
      return [
        '- 首选 `expect_effects: 状态路径=期望值`（世界该变而没变，这是这类失败的定义）；',
        '- 次选 `expect_tools: 落地那个动作的工具`（它连一次都没调过）；',
        '- **不要**用 `expect_contains: 已办理` —— 修复前那句话本来就在，它没有判别力。',
      ].join('\n');
    case 'empty_handed':
      return [
        '- 首选 `expect_tools: 子 agent 该调的那个工具`（它一次都没调过）；',
        '- 或 `expect_effects: 状态路径=期望值`（空手的结果就是世界没变）；',
        '- 修法通常在**结构**上（给那个子 agent 挂工具），断言只需把「它真的动过手」测住。',
      ].join('\n');
    case 'not_delegated':
      return [
        '- 首选 `expect_effects: 状态路径=期望值`（没人接手，世界于是没变）；',
        '- 或 `expect_tools: 那个子 agent 该调的工具`（一次都没发生过）；',
        '- **不要**写「要转给 access」这类措辞断言 —— 它测的是改编排计划，不是结果。',
      ].join('\n');
    case 'wrong_target':
      return [
        '- 首选 `expect_tools: 该由正确子 agent 调的那个工具`；',
        '- 必须配 `expect_tool_counts: 被误派的那个工具:0`（单边断言分不出「派错」与「都没做」）；',
        '- 文本断言在这里没有判别力：两个 agent 会说同一句结论。',
      ].join('\n');
    case 'tool_misuse':
      return [
        '- 首选 `expect_tools: 工具A → 工具B`（顺序就是这次修复的核心）；',
        '- 或 `expect_tool_counts: 不该调的那个:0`（误做类）；',
        '- 文本断言只在结论里有个必须出现的事实时才用。',
      ].join('\n');
    case 'wrong_answer':
      return [
        '- 首选 `expect_contains: 结论里那个事实`（修复后必须出现的那句）；',
        '- 配一条 `expect_not_contains: 修复前那句错话`，两条一起才有判别力；',
        '- 数字/格式类用 `expect_matches: 正则` 比包含更稳。',
      ].join('\n');
    case 'loop':
    case 'struggle':
      return [
        '- 首选 `expect_tool_counts: 工具:1`（重复调用/连错才成功是这类失败的形状）；',
        '- 或 `expect_stop: end_turn`（它当时没收尾）；',
        '- 不要写「回答要简洁」这类需要人来判的话。',
      ].join('\n');
    case 'tool_error':
    case 'stop_abnormal':
      return [
        '- 首选 `expect_stop: end_turn`（修复后该正常收尾）；',
        '- 或 `expect_tool_args: 工具:入参里必须出现的子串`（修的是入参而不是措辞）。',
      ].join('\n');
    case 'engineering':
      // 起草用例的入口在 `case draft`，而这一类失败通常不给它（`--mode` 指向的是
      // 某条能修的模式）。真被指向时，可用的判据就是「它能不能正常跑完」
      return [
        '- 首选 `expect_stop: end_turn`（工程故障的定义就是「没跑成」，修好即正常收尾）；',
        '- 不要写与业务结论有关的断言 —— 那条链路根本没走到，断言只会把环境问题伪装成答错。',
      ].join('\n');
    case 'budget':
    case 'context_overflow':
      return [
        '- 首选 `expect_contains: 结论里那个事实`（先把结果测住）；',
        '- 成本/上下文是**读数**不是判据：不要写「token 要小于 N」这类断言。',
      ].join('\n');
    case 'unknown':
      return [
        '- 先用结构化判据把「修前修后」分开：`expect_effects` / `expect_tools` / `expect_stop`；',
        '- 文本断言只写「结论里必须出现的那个事实」。',
      ].join('\n');
  }
}

/**
 * 参数化模板那一段 —— **只在它是模板时出现**。
 *
 * 三个事实缺一不可：这条断言会被多行复用（不写 ⇒ 模型当成一条普通用例，抄死这一行的
 * 订单号）、可以用占位符（不写 ⇒ 它不知道有这个写法，只能写死）、以及优先什么
 * （与数据无关的判据）。写死值会被 `case/draft-variants.ts` 的规则拒掉，而拒一条
 * 已经花过钱的稿子，不如第一次就告诉它。
 */
function renderVariants(columns: readonly string[] | undefined): string {
  if (columns === undefined) return '';
  return `
## 这条用例是参数化模板（一条正文 × N 行数据）
中间的任务与断言是模板：跑的时候会用 CSV 的每一行填充占位符。可用的列：${columns
    .map((c) => `\`${c}\``)
    .join('、')}。
- 你写的断言对**每一行**都生效 —— 不许把这一行的具体值（订单号、金额、姓名）写死在
  断言里，那种断言在这一行上红绿都对，换一行就永远红；
- 要指代某一行的数据，用占位符 \`{{列名}}\`（与任务里已有的写法一致），它会被逐行替换；
- 与数据无关的判据（调过哪个工具、调了几次、状态路径、收尾方式）天然对每一行成立，优先它们。
`;
}

function renderExisting(evalCase: EvalCase): string {
  const e = evalCase.expect;
  const lines: string[] = [];
  if (e.contains !== undefined) lines.push(`- expect_contains: ${e.contains.join(' / ')}`);
  if (e.notContains !== undefined)
    lines.push(`- expect_not_contains: ${e.notContains.join(' / ')}`);
  if (e.matches !== undefined) lines.push(`- expect_matches: ${e.matches}`);
  if (e.tools !== undefined) lines.push(`- expect_tools: ${e.tools.join(' → ')}`);
  if (e.toolCounts !== undefined) {
    lines.push(
      `- expect_tool_counts: ${Object.entries(e.toolCounts)
        .map(([k, v]) => `${k}:${v}`)
        .join(' ')}`,
    );
  }
  if (e.toolArgs !== undefined) {
    lines.push(
      `- expect_tool_args: ${e.toolArgs.map((a) => `${a.tool}:${a.substring}`).join(' / ')}`,
    );
  }
  if (e.effects !== undefined) {
    lines.push(
      `- expect_effects: ${e.effects.map((a) => `${a.path}=${String(a.value)}`).join(' / ')}`,
    );
  }
  if (e.skills !== undefined) lines.push(`- expect_skills: ${e.skills.join(' / ')}`);
  if (e.stop !== undefined) lines.push(`- expect_stop: ${e.stop.join(' / ')}`);
  if (e.ok !== undefined) lines.push(`- expect_ok: ${e.ok ? 'true' : 'false'}`);
  return lines.length === 0 ? '（没有任何断言 —— 这条当初只靠「跑通了」判定）' : lines.join('\n');
}

function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length <= max ? t : `${t.slice(0, max)}\n…（截断，共 ${t.length} 字）`;
}

export interface ParsedDraft {
  /** 断言行（已去掉首尾空白），交给用例解析器做最终校验 */
  readonly lines: readonly string[];
  readonly rationale: string;
}

/**
 * 解析起草结果。
 *
 * 刻意**不在这里校验断言语义** —— 那件事的单一来源是 `loadCaseFile`：写一份临时
 * 用例文件、用正式解析器读它。在这里再写一套「键名对不对、正则合不合法」，迟早在
 * 某个边上与正式解析器分叉，而分叉的那一侧通常是**更松**的那侧。
 *
 * 这里只做一件事：把「断言行 + 理由」从模型输出里切出来。
 */
export function parseDraft(text: string, source: string): ParsedDraft | null {
  const trimmed = text.trim();
  if (trimmed === 'NONE' || trimmed === '') return null;
  const lines = trimmed.split(/\r?\n/);
  const cut = lines.findIndex((l) => l.trim() === '---');
  const head = (cut === -1 ? lines : lines.slice(0, cut))
    .map((l) => l.trim())
    .filter((l) => l !== '');
  const rationale =
    cut === -1
      ? ''
      : lines
          .slice(cut + 1)
          .join(' ')
          .trim();
  const assertions = head.filter((l) => l.startsWith('expect_'));
  if (assertions.length === 0) {
    throw new DraftError(
      `${source}: 起草结果里没有任何 expect_* 行（输出开头：${trimmed.slice(0, 80)}）`,
    );
  }
  // 非断言行混进来 = 模型在解释或写正文。不要静默丢掉：它往往意味着输出格式跑偏，
  // 而被丢掉的那几行里可能正是一条它以为生效了的断言。
  const stray = head.filter((l) => !l.startsWith('expect_'));
  if (stray.length > 0) {
    throw new DraftError(
      `${source}: 断言行以外还有内容，格式不对：${stray.slice(0, 2).join(' | ')}`,
    );
  }
  return { lines: assertions, rationale };
}

/** 起草阶段的可预期错误（区别于「模型说改不出」的 null） */
export class DraftError extends Error {}
