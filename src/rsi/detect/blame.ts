import type { AssetSet } from '../../assets/types.js';
import { findAsset } from '../../assets/types.js';
import type { FailureSample } from '../types.js';

/**
 * 病根定位 —— 从失败证据里找出「哪一句资产正文说反了」。
 *
 * ## 为什么需要它
 *
 * `attribute.ts` 把「世界没变」（`外部状态 "X" 是 A，期望 B`）归成 `omission`，然后
 * `targets.ts` 用一条硬规则处理它：**主 agent 排第一**。理由是对的 —— 决策缺失时，
 * 缺的那句指令只能在有决策权的那份提示词里补。
 *
 * 但「世界没变」是**症状**，不是病因。它有三种完全不同的成因，修法互斥：
 *
 * | 成因 | 现场 | 该改谁 |
 * |---|---|---|
 * | 没做（决策缺失） | 技能只答了「能不能」，没人叫它落地 | 决策者 |
 * | **按错规则做了** | 技能正文明明写着「首选 X」，而用例要 Y | **那个技能** |
 * | 自由裁量错 | 谁都没写过这件事 | 决策者 |
 *
 * 第三种和第一种形状相同，第一种又有真机依据（2026-11-30 的 b02），所以硬规则一直
 * 留着。但第二种在 2026-12-02 的第四个陌生工程（`examples/rsi-warehouse`）上暴露了：
 * 技能里写着「首选新元商贸」，用例要「晨光乳业」（因为新元三日后到货），归因按
 * 「决策缺失」把主 agent 提到第一，于是提案给提示词加了 **7 步流程**去绕开那句
 * 错规则 —— 用例绿了，token +47.4%，**那句错话一字未动**。
 *
 * ## 判据
 *
 * 机械、可解释、零成本：失败证据给出了两个字面量 —— 实际发生过的 A 与用例要的 B。
 * 若某个**走过的**资产正文里有一行写着 A，而且是**在字面上叫人做 A**（那一行里没有 B），
 * 那它就是在说反话。
 *
 * 反过来，一行里同时写了 A 与 B（「首选 X；X 不可用则用 Y」）不算 —— 那是完整的条件
 * 规则，它没有漏掉分支。但**分在两行的不算完整**：第一行的「首选 X」与第二行的
 * 「X 缺货才用 Y」合起来只覆盖了缺货，覆盖不到「X 赶不上时效」这种情况，第一行仍然
 * 说反了。`rsi-warehouse` 正是这个形状。
 *
 * 刻意**只认字面量、不认数字**：金额、阈值、箱规这类数字冲突要的是「哪个数写错了」
 * 而不是「哪句写了」，判据完全不同，那边由 `propose/numerals.ts` 负责。
 * 把数字塞进这里只会让「正文里恰好出现 24」变成一条假证据。
 */
export interface BlameRef {
  /** `skill:name` / `agent:name` */
  readonly target: string;
  /** 命中那一行的原文 —— 进 rationale，也是「修完它必须变」的比对基线 */
  readonly quote: string;
  /** 实际发生过的字面量 */
  readonly actual: string;
  /** 用例要的字面量 */
  readonly expected: string;
  /** 有哪几条失败用例指向它 */
  readonly cases: readonly string[];
}

/** 失败句子 → (实际值, 期望值)。不是外部状态类失败就返回 undefined */
export function parseExpectation(
  failure: string,
): { actual: string; expected: string } | undefined {
  const m = /^外部状态 "[^"]+" 是 (.+?)，期望 (.+)$/.exec(failure.trim());
  if (m === null) return undefined;
  const actual = clean(m[1] ?? '');
  const expected = clean(m[2] ?? '');
  if (actual === '' || expected === '' || actual === expected) return undefined;
  return { actual, expected };
}

/** 去掉采样后缀与渲染自带的引号：`"晨光乳业"（2/3 次）` → `晨光乳业` */
function clean(raw: string): string {
  return raw
    .trim()
    .replace(/（\d+\/\d+ 次）$/, '')
    .replace(/^["「](.*)["」]$/, '$1')
    .trim();
}

/**
 * 这个失败模式指向谁 —— 按「指向它的失败用例数」降序，同数时技能优先。
 *
 * 技能优先的理由与 `targets.ts` 的窄优先一致：改一份被调用的技能，影响面比改整个
 * agent 的 system 小，而影响面小正是 RSI 敢动的前提。
 */
export function blamesOf(samples: readonly FailureSample[], assets: AssetSet): BlameRef[] {
  const byTarget = new Map<string, { ref: Omit<BlameRef, 'cases'>; cases: Set<string> }>();

  for (const sample of samples) {
    const hit = blameOne(sample, assets);
    if (hit === undefined) continue;
    const prev = byTarget.get(hit.target);
    if (prev === undefined) byTarget.set(hit.target, { ref: hit, cases: new Set([sample.case]) });
    else prev.cases.add(sample.case);
  }

  return [...byTarget.values()]
    .map((v) => ({ ...v.ref, cases: [...v.cases].sort() }))
    .sort(
      (a, b) =>
        b.cases.length - a.cases.length ||
        rank(a.target) - rank(b.target) ||
        a.target.localeCompare(b.target),
    );
}

/** 单条样本：第一个「写着 A、却把 B 分在别处」的走过资产 */
function blameOne(sample: FailureSample, assets: AssetSet): Omit<BlameRef, 'cases'> | undefined {
  const exp = firstExpectation(sample.failures);
  if (exp === undefined) return undefined;
  // 纯数字留给 numerals.ts：这里判的是「哪句写着 A」，数字要问的是「哪个数写错了」
  if (/^-?\d+(?:\.\d+)?$/.test(exp.actual)) return undefined;
  // 单字符字面量（"是"、"a"）在正文里到处都是，命中它等于随机指认
  if (exp.actual.length < 2) return undefined;

  const walked = [
    ...sample.skills.map((n) => `skill:${n}`),
    ...(sample.subagents ?? []).map((n) => `agent:${n}`),
  ];
  // 技能先于子 agent：同一件错事两边都写着时，改窄的那份
  for (const target of walked.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))) {
    const body = findAsset(assets, target)?.body;
    if (body === undefined) continue;
    const quote = quoteLine(body, exp.actual);
    if (quote === undefined) continue;
    // 同一句里把两条路都写了 ⇒ 这是一条完整的条件规则（「首选 X；X 不可用则 Y」），
    // 它没有漏掉分支，错不在它的写法上。
    //
    // 分在两行则**不算**：第一行是「首选 X」，第二行可能是「X 缺货才用 Y」，
    // 而这次 X 并没有缺货、只是赶不上时效 —— 条件不覆盖这种情况，第一行仍然说反了。
    // `rsi-warehouse` 正是这个形状（「首选新元」/「新元缺货才用晨光」分两条）。
    if (quote.includes(exp.expected)) continue;
    return { target, quote, actual: exp.actual, expected: exp.expected };
  }
  return undefined;
}

/** 模式里第一条能解析出「实际/期望」的失败 —— 一个模式内这几句通常同源 */
function firstExpectation(
  failures: readonly string[],
): { actual: string; expected: string } | undefined {
  for (const f of failures) {
    const exp = parseExpectation(f);
    if (exp !== undefined) return exp;
  }
  return undefined;
}

/** 命中那一行（去掉列表符号与首尾空白）；正文没有换行时退回整段 */
function quoteLine(body: string, actual: string): string | undefined {
  for (const raw of body.split('\n')) {
    if (!raw.includes(actual)) continue;
    const line = raw.replace(/^\s*(?:[-*+]|\d+\.)\s*/, '').trim();
    if (line !== '') return line;
  }
  return undefined;
}

function rank(target: string): number {
  return target.startsWith('skill:') ? 0 : 1;
}
