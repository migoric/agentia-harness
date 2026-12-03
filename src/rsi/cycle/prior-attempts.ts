import type { WorkspacePaths } from '../../config/index.js';
import { readCycles } from '../record/cycles.js';
import type { AssetPatch, Proposal } from '../types.js';

/**
 * 「这条提案在**同一份资产**上已经被验过了，结论是这个」—— 让 RSI 不重花那笔钱。
 *
 * 为什么这不是优化而是修正：一轮只验一个提案（单变量原则），而验证是整轮里**唯一**
 * 为改动花的钱。模型在看不到「上次提的就是这一条」时，会稳定地重交同一份正文 ——
 * 提示词、失败证据、教训都没变，它没有理由换一个答案。于是同一份补丁被验第二次，
 * 得到的自然是同一个结论（同资产、同用例、同模型 ⇒ 差异只剩采样噪声），而这一轮
 * 真正的新提案没有机会被验（`maxVerify` 的额度已经花掉了）。
 *
 * 三条边界，都是为了「宁可不省，不可省错」：
 *
 * 1. **只认逐字相同的补丁**（target + before + after + settings 全等）。相似不算：
 *    改一个词就可能换一个结论，那不是已知答案。
 * 2. **只认资产指纹相同的轮次**。资产变过之后同一段正文的含义就变了 —— 上一轮被拒的
 *    写法，这一轮可能是对的（别的改动改变了上下文）。指纹不同一律当新提案。
 * 3. **被预算截断的那次不算结论**。`incomplete` 是「没验完」，把它当「验过且失败」
 *    会让加预算之后的正当重试被永久跳过。
 */
export interface PriorAttempt {
  readonly cycleId: string;
  readonly at: string | undefined;
  /** 那次为什么没成（门的原话，或留出集的否决理由） */
  readonly reason: string;
}

export interface PriorAttempts {
  readonly assetFingerprint: string;
  /** patchKey → 最近一次的结论（同一补丁被验多次时取**最新**的） */
  readonly byPatch: ReadonlyMap<string, PriorAttempt>;
}

/** 补丁的身份 —— 四个字段全等才算「同一份」；顺序无关的 settings 按 key 排 */
export function patchKey(p: AssetPatch): string {
  const settings =
    p.settings === undefined
      ? ''
      : Object.keys(p.settings)
          .sort()
          .map((k) => `${k}=${p.settings?.[k] ?? ''}`)
          .join('\u0001');
  return [p.target, p.ablate === true ? 'retire' : '', p.before, p.after, settings].join('\u0000');
}

/**
 * 读历史里「在同一份资产上验过、且没成」的补丁。
 *
 * 数据来自 `cycles/*.json` 的 `verified[]` —— 那里已经完整记着提案本体与门的结论，
 * 不新开账本。被采纳的提案不会进来（资产变了，指纹就对不上），所以这里的每一条
 * 都是「试过、没成、且试的条件和现在一样」。
 */
export function priorAttempts(config: WorkspacePaths, assetFingerprint: string): PriorAttempts {
  const byPatch = new Map<string, PriorAttempt>();
  for (const record of readCycles(config)) {
    for (const v of record.verified) {
      // 指纹不同 ⇒ 那一刻的资产不是现在这份，结论不可搬用
      if (v.baseline.assetFingerprint !== assetFingerprint) continue;
      // 预算截断 / 用例集变了 / 不可比：这几种「没成」不是对补丁的判定
      if (v.gate.code === 'incomplete') continue;
      const key = patchKey(v.proposal.patch);
      // 指纹相同却仍走到这里 ⇒ 它当时**没有**被采纳（采纳会改资产、指纹就对不上了）：
      // 要么门拒了，要么过了门但没有可核对的收益（`whyReject`），要么是 dry-run 的
      // 「本会采纳」。三种都是「这份补丁在这份资产上的答案」，措辞分开是为了让人看得懂。
      const reason =
        v.holdout !== undefined && !v.holdout.gate.ok
          ? `留出集未通过：${v.holdout.gate.reason}`
          : v.gate.ok
            ? `过了门但当时没有被采纳（${v.gate.reason}）`
            : v.gate.reason;
      // 越往后越新：同一补丁被验多次时保留最后那条结论
      byPatch.set(key, { cycleId: record.cycleId, at: record.at, reason });
    }
  }
  return { assetFingerprint, byPatch };
}

/**
 * 这条提案是不是「已经知道答案」的那一条。
 *
 * 指纹不符时返回 `undefined`（而不是报错）：`prior` 是**建议性**的加速手段，
 * 拿不到它只该退化成旧行为（照验），不该让整轮停下。
 */
export function duplicateOf(
  prior: PriorAttempts | undefined,
  proposal: Proposal,
): PriorAttempt | undefined {
  if (prior === undefined) return undefined;
  return prior.byPatch.get(patchKey(proposal.patch));
}
