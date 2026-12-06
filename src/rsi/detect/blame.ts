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
 * 这条「分两行不算」有一个反例，2026-12-02 第六个陌生工程（`examples/rsi-shadow`）
 * 压出来了：若两行**各自独立**地给出了 A 与 B 的处置（「窗口内 → approved」/
 * 「超出窗口 → rejected」），那这份资产已经把两条路都覆盖了 —— 此时 A 出现在正文里
 * 是因为 A 本来就是合法结论，不是因为哪句说反了。判这种假阳性，提案会在正确条款上
 * 加补丁（「以客户最新陈述为准」），用例绿了，而真正的病根（主提示词里「沿用第一次
 * 判断」同它正面冲突）一字未动，两份真相并存。见 `coversBothSides`。
 *
 * 字面量这条路**不认数字**：金额、阈值、箱规这类数字冲突要的是「哪个数写错了」而不是
 * 「哪句写了」，按字面量找只会让「正文里恰好出现 24」变成一条假证据。
 *
 * 但数字**不是没有病根**，它的判据是另一条：数字是**算出来的**，算法只存在于走过的那份
 * 技能里。2026-12-02 的第五个陌生工程（`examples/rsi-subscription`）给出了反例 ——
 * `refund_prorate` 把日费写成 8 元（年费 3650 ÷ 365 = 10，应为 10），失败证据是
 * 「算出来 2560，期望 3200」。因为走的是纯数字，这里返回了 undefined，`omission` 例外
 * 于是把主 agent 提到第一，提案在主提示词里**重写了一遍折算口径**，还加了一句
 * 「`refund_prorate` 返回的条款若与均价口径不一致，一律以均价口径为准」，然后被采纳：
 * 用例绿了、token −2.3%、那份技能里的 8 元**一字未改**，只是从此被上层宣告作废。
 *
 * 所以数字走这一条：**病根 = 唯一走过的那份技能**（口径只能由它定义）。不要求逐字命中，
 * 因为它给的是计算结果，不是原文。
 */
export interface BlameRef {
  /** `skill:name` / `agent:name` */
  readonly target: string;
  /** 命中那一行的原文 —— 进 rationale，也是「修完它必须变」的比对基线。数值型为空 */
  readonly quote: string;
  /** 实际发生过的字面量 */
  readonly actual: string;
  /** 用例要的字面量 */
  readonly expected: string;
  /** 有哪几条失败用例指向它 */
  readonly cases: readonly string[];
  /**
   * 数值型病根（`actual` / `expected` 都是数字）。此时 `quote` 为空：正文里没有那一行，
   * 只有一条算得出这个数的公式或常量。判「碰到病根」因此不看引用，只看改的是不是它。
   */
  readonly numeric?: true | undefined;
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
  // 两边都是数 ⇒ 走数值那条（计算结果不会逐字出现在正文里，按字面量找不到）
  if (isNumber(exp.actual) && isNumber(exp.expected)) return blameNumeric(sample, assets, exp);
  // 纯数字对字面量（「是 2560，期望 active」）是两类失败混在一起，指认哪边都是猜
  if (isNumber(exp.actual)) return undefined;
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
    // 取「第一个含 A 且不含 B 的行」：同一句里把两条路都写了（「首选 X；X 不可用则 Y」）
    // 或者只是枚举可用值（「只有四档：P0 / P1 / P2 / P3」）的那一行都不算说反了，
    // 但那份资产里**别的行**仍可能在说反 —— 所以跳过这一行继续找，不整份作废。
    //
    // 分在两行则**不算完整**：第一行是「首选 X」，第二行可能是「X 缺货才用 Y」，
    // 而这次 X 并没有缺货、只是赶不上时效 —— 条件不覆盖这种情况，第一行仍然说反了。
    // `rsi-warehouse` 正是这个形状（「首选新元」/「新元缺货才用晨光」分两条）。
    const quote = quoteLine(body, exp.actual, exp.expected);
    if (quote === undefined) continue;
    // 但**两句各自独立**地给出了 A 与 B 的处置时，这份资产已经把两条路都覆盖了：
    // 「窗口内 → approved」与「超出窗口 → rejected」正是如此。此时 A 出现在正文里
    // 是因为 A 本来就是合法结论，不是因为哪句说反了。2026-12-02 第六个陌生工程
    // （`examples/rsi-shadow`）实测到这条假阳性：失败是「approved，期望 rejected」，
    // 它命中了 return_policy 里那条正确的「窗口内 → approved」，提案于是在正确条款
    // 上加了「以客户最新陈述为准」——用例绿了，而病根（主提示词里「沿用第一次判断」
    // 与它正面冲突）一字未动，两份真相并存。
    if (coversBothSides(body, exp.actual, exp.expected)) continue;
    return { target, quote, actual: exp.actual, expected: exp.expected };
  }
  return undefined;
}

/**
 * 数值型病根：算出来的数不对，口径只可能在**唯一走过的那份技能**里。
 *
 * 三条限制都是为了不猜：
 * - **只认技能**。数字由规则算出来，而规则写在技能里；agent 的提示词通常只转述流程。
 * - **必须恰好一份**。走过两份技能时，谁定的口径无法从证据里区分 —— 此时不指认，
 *   让候选表按默认顺序走，比指错一份强。
 * - **正文里得有数字**。一个数都没有的技能算不出这个值，那这个值另有来源（工具的
 *   returns 模板、seed、外部系统），不归它背锅。
 */
function blameNumeric(
  sample: FailureSample,
  assets: AssetSet,
  exp: { actual: string; expected: string },
): Omit<BlameRef, 'cases'> | undefined {
  if (sample.skills.length !== 1) return undefined;
  const name = sample.skills[0];
  if (name === undefined) return undefined;
  const target = `skill:${name}`;
  const body = findAsset(assets, target)?.body;
  if (body === undefined) return undefined;
  if (!/\d/.test(body)) return undefined;
  return { target, quote: '', actual: exp.actual, expected: exp.expected, numeric: true };
}

function isNumber(v: string): boolean {
  return /^-?\d+(?:\.\d+)?$/.test(v);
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

/**
 * 命中那一行（去掉列表符号与首尾空白）。
 *
 * 「同一行同时写了 A 与 B」在这里**跳过这一行、继续往下找**，而不是整份资产作废 ——
 * 2026-12-06 第九个陌生工程（`examples/rsi-triage`）真机撞出来的：分诊员正文第一行是
 * 「你给工单定优先级，只有四档：P0 / P1 / P2 / P3。」（枚举可用值），规则行在下面。
 * 旧写法取「第一个含 A 的行」，拿到的是那句枚举，它同时含 B 于是整份资产被放过 ——
 * 归因因此返回空，提案按 `omission` 例外去改了主 agent，第一稿被门 BLOCK，才靠
 * 「首选被否换目标」摸回子 agent。代价是一整轮候选。
 *
 * 枚举行与「一句话写清条件分支」（`首选 X；X 缺货才用 Y`）在这一步是同一个形状，
 * 都跳过就行：前者下面还有规则行可指，后者本来就不该指认（整份资产没有哪一句说反了，
 * 循环末尾返回 undefined）。
 */
function quoteLine(body: string, actual: string, expected: string): string | undefined {
  for (const raw of body.split('\n')) {
    if (!raw.includes(actual)) continue;
    const line = raw.replace(/^\s*(?:[-*+]|\d+\.)\s*/, '').trim();
    if (line === '') continue;
    if (line.includes(expected)) continue;
    return line;
  }
  return undefined;
}

/**
 * 两行各有**独立**的结论 ⇒ 这份资产覆盖了两种情形，不是它说反了。
 *
 * 这是 `blameOne` 里那条「同一行写了 A 和 B 不算」的镜像：写法完整有两种形状 ——
 * 一句里写清条件分支，或多句分别给出 A 与 B 的处置。前者已在循环里排掉，后者在这里。
 *
 * 「独立」的判据是 **B 那一行不再提 A**。`「A 缺货才用 B」`正是反例：它把 A 当条件，
 * 说的还是同一件事的第二半，覆盖不到「A 赶不上时效」（`rsi-warehouse` 的真病根）。
 * 所以只比字面量不够 —— 「新元缺货才用晨光」里没有全称「新元商贸」，按全串比对会
 * 把它当成独立的一句。中文取两字片段、英文取整词，才抓得住这种简称。
 */
function coversBothSides(body: string, actual: string, expected: string): boolean {
  const lines = body.split('\n');
  if (!lines.some((l) => l.includes(actual) && !l.includes(expected))) return false;
  return lines.some((l) => l.includes(expected) && !l.includes(actual) && !mentions(l, actual));
}

/** `src` 是否提到 `word`：中文按两字片段（应对简称），ASCII 按整词 */
function mentions(src: string, word: string): boolean {
  if (/^[\x20-\x7e]+$/.test(word)) {
    return new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(src);
  }
  if (src.includes(word)) return true;
  for (let i = 0; i + 2 <= word.length; i += 1) {
    if (src.includes(word.slice(i, i + 2))) return true;
  }
  return false;
}

function rank(target: string): number {
  return target.startsWith('skill:') ? 0 : 1;
}
