import type { EvalCase } from '../../evals/types.js';
import { classify } from '../detect/attribute.js';
import type { FailureKind, FailureSample } from '../types.js';
import { alreadyAsserted } from './draft-cover.js';
import { assertionsOf } from './draft-file.js';

/**
 * 起草的**形状判据** —— 从 `case/draft.ts` 拆出来（400 行守卫）。
 *
 * 拆的边界是「起草一次之后，还该不该留下它」：那边管红绿双跑（事实），这里管
 * 三件规则式的事 —— 去重、失败类目、断言的形状。它们都不调模型、都能单测，
 * 而且判坏的后果不同（红绿判的是「有没有判别力」，这里判的是「有没有新增东西」）。
 */

/**
 * 这次失败属于哪一类 —— 规则式推一次，不额外花钱。
 *
 * 只在 `--mode` 没给时用。读的是**修复前那次的断言失败描述**，走的是与归因同一个
 * `classify()`：两处各写一套「什么算 omission」，迟早会在某条边上分叉，而分叉的那
 * 一侧通常是更松的那侧（于是起草人从此拿不到状态断言的模板）。
 *
 * `stopReason` 写死 `end_turn` 是有代价的：`loop` 一类认不出来。但 `RunReading`
 * 里没有收尾方式，而这里唯一的用途是选断言模板 —— 猜一个具体的收尾方式比留空更糟。
 */
export function inferKind(
  base: EvalCase,
  red: { readonly failures: readonly string[] },
): FailureKind {
  const sample: FailureSample = {
    case: base.name,
    failures: red.failures,
    stopReason: 'end_turn',
    tokens: 0,
    iterations: 1,
    excerpt: '',
    skills: [],
    subagents: [],
  };
  return classify(sample).kind;
}

/** 断言行 → 类型分布（键与 `DRAFT_KEYS` 同一套语义，但用短名，便于在列表里对齐） */
export function assertionKindsOf(lines: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim();
    const short = KEY_SHORT[key];
    if (short === undefined) continue;
    out[short] = (out[short] ?? 0) + 1;
  }
  return out;
}

const KEY_SHORT: Readonly<Record<string, string>> = {
  expect_contains: 'contains',
  expect_not_contains: 'notContains',
  expect_matches: 'matches',
  expect_not_matches: 'notMatches',
  expect_tools: 'tools',
  expect_tool_counts: 'toolCounts',
  expect_tool_args: 'toolArgs',
  expect_effects: 'effects',
  expect_skills: 'skills',
  expect_stop: 'stop',
};

/**
 * 去重第二段（C3）：这几条是不是已经一字不差地写在用例里了。
 *
 * 只在**一条新的都没有**时返回理由 —— 4 条里重复 3 条、新增 1 条时这次起草仍有价值，
 * 拒它就是拿「不够好」当「没用」。
 */
export function redundancyProblem(
  assertions: readonly string[],
  base: EvalCase,
): string | undefined {
  const repeated = alreadyAsserted(assertions, assertionsOf(base.expect));
  if (repeated.length < assertions.length) return undefined;
  return (
    `这几条断言用例里已经有了（${repeated.join(' / ')}）—— 没有新增判别力。` +
    '要加深这条场景就直接改那份用例的断言，别再起草一份'
  );
}

/**
 * 从失败描述里还原「用例本来就期望的世界状态」。
 *
 * `expect_effects` 的信息**已经在现场**：失败句子是
 * `外部状态 "bookings.B-204.date" 是 "2026-12-05"，期望 "2026-12-09"` ——
 * 路径与期望值都是用例自己声明的，不是猜的。起草人（模型）却几乎从不写这条，
 * 它更愿意写 `expect_tools` / `expect_contains`：前者证不了世界变了，后者是文本。
 *
 * 所以这一步用规则补，而不是再劝一次提示词：`omission` 的定义就是「世界没变」，
 * 少了这条断言，这份草稿测的就不是这件事。补不出来（失败文本不是外部状态）就原样
 * 返回，交给 `shapeProblem` 拒 —— 不猜。
 */
export function effectsFromFailures(failures: readonly string[]): string[] {
  const out: string[] = [];
  for (const line of failures) {
    const m = /^外部状态 "([^"]+)" 是 .*?，期望 (.+)$/.exec(line.trim());
    if (m === null) continue;
    // 采样跑会在期望值后面加「（2/3 次）」—— 那是读数，不是值的一部分
    const raw = (m[2] ?? '')
      .trim()
      .replace(/（\d+\/\d+ 次）$/, '')
      .trim();
    // `show()` 渲染的字符串自带引号，写进 `path=value` 时要去掉；数字没有引号
    const value = raw.replace(/^["「](.*)["」]$/, '$1');
    const assertion = `expect_effects: ${m[1]}=${value}`;
    if (!out.includes(assertion)) out.push(assertion);
  }
  return out;
}

/**
 * `omission` 缺状态断言时补上（信息来自失败句子），别的情况下原样返回。
 *
 * 补的位置是**模型输出与形状校验之间**：补完仍要过 `shapeProblem`（否则「补了」
 * 会变成「绕过校验」的理由），但补得出来时它自然就过了 —— 因为补的正是那条判据。
 */
export function withEffectFallback(
  kind: FailureKind,
  assertions: readonly string[],
  failures: readonly string[],
): string[] {
  if (kind !== 'omission') return [...assertions];
  const shape = assertionKindsOf(assertions);
  if ((shape.effects ?? 0) > 0 || (shape.toolCounts ?? 0) > 0) return [...assertions];
  const recovered = effectsFromFailures(failures);
  return recovered.length === 0 ? [...assertions] : [...assertions, ...recovered];
}

/**
 * 判据形状（C4）：`omission` 是「该做没做」，它的正确判据是**状态断言**。
 *
 * 全是 `expect_contains` 的草稿测的是「话有没有说对」，而这类失败的现场恰恰是
 * 「话说得很像、世界没变」—— 那种断言在修复前也可能成立，红绿双跑会拒掉它，
 * 但先说清原因能省一次往返，也让下一次起草知道该写什么。
 */
export function shapeProblem(kind: FailureKind, assertions: readonly string[]): string | undefined {
  if (kind !== 'omission') return undefined;
  const shape = assertionKindsOf(assertions);
  if ((shape.effects ?? 0) > 0 || (shape.toolCounts ?? 0) > 0) return undefined;
  return (
    'omission（该做没做）需要状态断言：至少一条 `expect_effects: 路径=值` ' +
    '（或 `expect_tool_counts: 落地工具:1`）。全是文本包含测不出「世界没变」——' +
    '那正是这类失败的形状'
  );
}

export interface PatchCopyReport {
  /** 剥掉抄袭项之后剩下的断言 */
  readonly kept: readonly string[];
  /** 被剥掉的（原句 + 命中的那个「补丁才有的词」） */
  readonly dropped: readonly { readonly assertion: string; readonly token: string }[];
}

/**
 * 剥掉「拿补丁的模板去拼正则」的断言 —— 它测的是修复的写法，不是业务行为。
 *
 * 红绿双跑只能证明「修复前不成立、修复后成立」，证明不了**这条断言在别的正确修法下
 * 也成立**。于是当修复往正文里塞了一句自证格式时（真机 2026-12-02：`rsi-warehouse`
 * 的补丁要求回答里写「首选 X：可供量 N 件 → 故选 Y」），起草器就把它拼成
 * `expect_matches: 首选[\s\S]*故选` —— 红绿当然成立，因为它测的就是那个补丁；
 * 换任何一个同样正确的修法立刻变红，而账本记的是「已验证」。
 *
 * ## 为什么只认这一种
 *
 * 判据是「**正则**＋**通配符**」两个条件同时成立：模板里带变量（X、N、Y），模型没法
 * 照抄，只能用 `[\s\S]*` 把两端缝起来 —— 这个缝合动作就是「我在复述一个模板」的物证。
 *
 * 不扩展到 `expect_contains`：修复本来就会引入新行为，而断言那个行为是对的。
 * 反例就在仓库里（`tests/rsi/rsi-case-draft.test.ts` 的 H-5 那条）：修复让模型先
 * 「核对订单」，草稿写 `expect_contains: 核对订单` —— 这个词确实只出现在修复后，
 * 但它描述的是**行为**，任何一个做对这件事的修法都满足它。按「新词」一刀切会把
 * 这条最好的判据也剥掉。这个边界是有代价的：`expect_contains` 抄模板仍然拦不住，
 * 留给红绿双跑与人 promote 前那一眼。
 *
 * 两条排除：**纯数字不剥**（改对限额时 `expect_contains: 200` 是业务值），
 * **只删不加的修法**没有新词可抄。
 */
export function dropPatchCopy(
  assertions: readonly string[],
  fix: { readonly before: string; readonly after: string },
): PatchCopyReport {
  const kept: string[] = [];
  const dropped: { assertion: string; token: string }[] = [];
  for (const line of assertions) {
    const colon = line.indexOf(':');
    const key = colon === -1 ? '' : line.slice(0, colon).trim();
    if (colon === -1 || key !== 'expect_matches') {
      kept.push(line);
      continue;
    }
    const literal = line.slice(colon + 1);
    // 没有通配符就没有「缝合模板」这个动作 —— 那种正则与 contains 是一回事
    if (!/\[[^\]]*\]|\.\*|\.\+/.test(literal)) {
      kept.push(line);
      continue;
    }
    const hit = tokensOf(literal).find((t) => !fix.before.includes(t) && fix.after.includes(t));
    if (hit === undefined) kept.push(line);
    else dropped.push({ assertion: line, token: hit });
  }
  return { kept, dropped };
}

/** 字面量切词：去掉正则语法，按空白与中文标点断句 */
function tokensOf(literal: string): string[] {
  const plain = literal
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\\./g, ' ')
    .replace(/[(){}*+?|^$.]/g, ' ');
  return plain
    .split(/[\s，。、；：！？「」『』（）,.;:!?"'`]+/)
    .map((t) => t.trim())
    .filter((t) => t !== '' && !/^[\d.-]+$/.test(t))
    .filter((t) => (/[\u4e00-\u9fa5]/.test(t) ? t.length >= 2 : t.length >= 4));
}
