import type { AssetSet } from '../../assets/types.js';
import { assetKey } from '../../assets/types.js';
import type { EvalReport } from '../../evals/types.js';
import { filterTargets } from '../propose/target-filter.js';
import { type ManifestFacts, unverifiedOf } from '../record/manifest.js';
import type { AssetPatch, Proposal, VerifyOutcome } from '../types.js';

/**
 * 消融（ablation）—— 「**整份退役**会不会更好？」
 *
 * 与 `shrink.ts` 的分工：简化问「能不能变短」，**默认这份资产有用**；消融问的是
 * 另一个问题：把它从工具表里拿掉，用例是照样过、还是反而更好（Uber 2026-11：
 * 5000+ 技能里 Tool discovery / Code search / Dataset metadata 三个消融后落在噪声带
 * —— 模型自己就会，技能是纯成本）。按简化的逻辑这类资产永远删不掉：它们只是
 * 「可以更短」，不是「没用」。
 *
 * 机制上刻意**不走 LLM**：消融是对照实验，提案是机械的（每个被调用过的技能一条），
 * 判据是机械的（通过率不降 + 成本显著降），中间没有任何需要「想」的环节。
 * 走 LLM 只会多花一次调用，还可能让它为了保住技能而拒绝提案。
 *
 * 退役 ≠ 删文件：frontmatter 写 `retired: true`，正文原样保留 —— 回滚只是删一行；
 * 也让「退役了什么」在 git diff 里一眼可见，而不是一个被删掉的文件。
 */

/** 成本至少要降这么多才算「退役更好」（0.1 = 10%）；`CycleOptions.ablateMinGain` 可覆盖 */
export const DEFAULT_ABLATE_GAIN = 0.1;

export function isAblatePatch(patch: AssetPatch): boolean {
  return patch.ablate === true;
}

/**
 * 基线里**实际被调用过**的技能，每个一条消融提案。
 *
 * 只消融被调用过的：没被调用过的技能本来就不花钱（它只占一行描述），退役它验证不出
 * 任何东西 —— 成本门不会过，白跑一遍评测。已退役的不再提。
 */
export function ablateProposals(
  baseline: EvalReport,
  assets: AssetSet,
  now = Date.now(),
  facts?: ManifestFacts | undefined,
): Proposal[] {
  const invoked = new Set<string>();
  for (const c of baseline.cases) for (const s of c.skills) invoked.add(s);
  const out: Proposal[] = [];
  let seq = 0;
  for (const skill of assets.skills) {
    if (skill.retired || !invoked.has(skill.name)) continue;
    const target = assetKey(skill);
    out.push({
      id: `p-${now}-${seq++}`,
      modeId: `ablate:${target}`,
      kind: 'ablate',
      rationale: `消融对照：退役 ${target}（基线里被 ${countUses(baseline, skill.name)} 条用例调用过）`,
      manifest: {
        evidence: baseline.cases
          .filter((c) => c.skills.includes(skill.name))
          .map((c) => `case:${c.name}`)
          .sort(),
        hypothesis: `ablate：${target} 可能是「模型自己就会」的能力，留着只花成本`,
        prediction: `退役 ${target} 后，用过它的用例通过率不降，且整套评测成本至少降 ${DEFAULT_ABLATE_GAIN * 100}%`,
        risk: '退役后模型拿不到这份指引，用过它的用例可能答错；由 train 回归门与留出集验证兜底',
        ...(facts === undefined ? {} : { unverified: unverifiedOf(facts) }),
      },
      patch: { target, before: skill.body, after: skill.body, ablate: true },
      layer: 'L1',
    });
  }
  return out;
}

/**
 * 本轮消融提案的「可验证清单」与审计记录（三态互斥，每条技能恰好落进其中一态）：
 * 验证 / 超过本轮上限 / 远端没有文件映射。
 *
 * @param maxAblate 本轮最多验几条（缺省 1）—— 每条消融都要跑一遍评测，不设上限时
 *   10 个技能就是 10 遍；按调用次数降序取前 N，先试最贵的那个。
 */
export function ablateQueue(
  baseline: EvalReport,
  assets: AssetSet,
  opts: {
    readonly maxAblate: number;
    readonly facts: ManifestFacts;
    readonly allowedTargets?: ((target: string) => boolean) | undefined;
  },
): AblateQueue {
  const { stageable, rejected } = filterTargets(
    ablateProposals(baseline, assets, Date.now(), opts.facts),
    opts.allowedTargets,
  );
  const ranked = [...stageable].sort(
    (a, b) =>
      countUses(baseline, skillName(b.patch.target)) -
      countUses(baseline, skillName(a.patch.target)),
  );
  return {
    verify: ranked.slice(0, opts.maxAblate),
    skipped: ranked.length - Math.min(ranked.length, opts.maxAblate),
    rejected: [
      ...rejected,
      ...ranked.slice(opts.maxAblate).map((proposal) => ({
        proposal,
        reason: `超过本轮消融上限（${opts.maxAblate}），本次不验证`,
      })),
    ],
  };
}

const skillName = (target: string): string => target.slice(target.indexOf(':') + 1);

export interface AblateQueue {
  /** 本轮要验证的（已按调用次数降序截断） */
  readonly verify: Proposal[];
  /** 超过本轮上限、下次再试的条数 */
  readonly skipped: number;
  /** 不验证的提案与理由（上限之外 / 远端没有文件映射） */
  readonly rejected: { readonly proposal: Proposal; readonly reason: string }[];
}

function countUses(report: EvalReport, skill: string): number {
  return report.cases.filter((c) => c.skills.includes(skill)).length;
}

export interface AblateVerdict {
  readonly ok: boolean;
  readonly reason: string;
}

/**
 * 消融的采纳判据：门放行（无回归）之后，成本（或 token 代理）必须**至少降 minGain**。
 *
 * 为什么不复用「有用例变好」：退役一份有用的东西不会让任何用例变好，按那条判据
 * 永远采纳不了 —— 而消融要的恰恰是「没变差、更便宜」。与简化轮同一个精神：
 * 换来的是一个**可机械核对**的收益。
 *
 * 成本不可比（未定价 / 脚本客户端）时门已经退回 token 判据（`costBasis`），这里跟它
 * 走同一条；两边都没有读数时不采纳 —— 省了多少都不知道，就不能说「更便宜」。
 */
export function ablateVerdict(
  outcome: VerifyOutcome,
  minGain = DEFAULT_ABLATE_GAIN,
): AblateVerdict {
  const basis = outcome.gate.costBasis;
  const delta = basis === 'cost' ? outcome.gate.costDelta : outcome.gate.tokenDelta;
  // NaN 与缺席同罪：「省了多少都不知道，就不能说更便宜」—— NaN 会让 `delta > -minGain`
  // 恒 false 从而**误判成采纳**，方向恰好反了（`x > NaN` 恒假 ⇒ 不拒 ⇒ 放行）
  if (delta === undefined || Number.isNaN(delta)) {
    return { ok: false, reason: '消融：成本与 token 都没有读数，无法判断是否更便宜' };
  }
  const pct = (Math.abs(delta) * 100).toFixed(1);
  if (delta > -minGain) {
    return {
      ok: false,
      reason: `消融：${basis === 'cost' ? '成本' : 'token'}只变化 ${(delta * 100).toFixed(1)}%（需至少降 ${(minGain * 100).toFixed(0)}%），这份技能留着没有坏处`,
    };
  }
  return { ok: true, reason: `消融：${basis === 'cost' ? '成本' : 'token'}降了 ${pct}%` };
}
