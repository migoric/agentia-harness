import { HarnessError } from '../../errors.js';
import { type Fail, objectAt, onlyKeys, requiredText } from '../../util/shape.js';
import type { FailureMode } from '../types.js';
import type { ChangeManifest } from './change-manifest.js';

// 定义住在 change-manifest.ts（断 types ↔ manifest 的类型级环）。这里 re-export：
// `src/index.ts` 与既有调用一直从本模块取它。
export type { ChangeManifest };

/** 手写清单是「配置形状」类失败（退出码 2）—— 与手写提案的判定同码 */
const fail: Fail = (message, cause) => {
  throw new HarnessError('config.invalid', message, cause);
};

const MANIFEST_KEYS = ['evidence', 'hypothesis', 'prediction', 'risk', 'unverified'] as const;

/**
 * 验证设置的三个事实 —— 决定「这次绿灯证明不了什么」。
 *
 * 由编排层给（它手里有 split 与成本读数），提案器不猜：猜出来的「未验证」要么是
 * 套话，要么把验过的说成没验。
 */
export interface ManifestFacts {
  /** 工程配了留出集（采纳前会在它上面再跑一遍） */
  readonly holdout: boolean;
  /** 每条用例采样几次（`--repeat`）；1 = 单次采样 */
  readonly repeat: number;
  /** 成本读数可信（所有模型都在价格表内） */
  readonly costKnown: boolean;
}

/** 从归因结果生成清单 —— 不调模型，避免「假设」本身是概率性的 */
export function manifestFor(
  mode: FailureMode,
  target: string,
  facts?: ManifestFacts | undefined,
): ChangeManifest {
  const refs = new Set<string>([`mode:${mode.id}`, ...mode.cases.map((c) => `case:${c}`)]);
  for (const s of mode.samples) {
    if (s.traceId !== undefined) refs.add(`trace:${s.traceId}`);
  }
  const cases = mode.cases.slice(0, 5).join(', ');
  return {
    evidence: [...refs].sort(),
    hypothesis:
      mode.kind === 'struggle'
        ? `struggle：${mode.signature}（${mode.count} 条用例断言通过但过程费劲）`
        : `${mode.kind}：${mode.signature}（${mode.count} 条失败）`,
    prediction:
      mode.kind === 'struggle'
        ? `改 ${target} 后，${mode.cases.length} 条用例（${cases}${mode.cases.length > 5 ? '…' : ''}）的挣扎读数应下降，且通过率不降`
        : `改 ${target} 后，${mode.cases.length} 条用例（${cases}${mode.cases.length > 5 ? '…' : ''}）应从失败转为通过`,
    risk:
      mode.kind === 'struggle'
        ? '为了「更果断」而砍掉必要的核对步骤，可能让原本通过的用例答错；由 train 回归门与留出集验证兜底'
        : '同一资产也被其它用例使用，可能引入回归；由 train 回归门与留出集验证兜底',
    ...(facts === undefined ? {} : { unverified: unverifiedOf(facts) }),
  };
}

/**
 * 「这套自动检查证明不了什么」—— 每一条都对应门里的一个**明确缺口**，不是套话：
 * - 没留出集 ⇒ 新用例上的泛化没验（train 上的「修好」可能是过拟合）；
 * - 单次采样 ⇒ 通过率变化没过显著性检验（一条用例的翻转可能只是采样抖动）；
 * - 成本未定价 ⇒ 成本门没生效，「没变贵」这句话没有依据；
 * - 断言只验写了的属性 ⇒ 这一条永远在：门只能验 eval 里写了的东西。
 */
export function unverifiedOf(facts: ManifestFacts): string[] {
  const out: string[] = [];
  if (!facts.holdout) out.push('没有留出集：对新用例的泛化性未验证');
  if (facts.repeat <= 1) out.push('单次采样：通过率变化未做显著性检验（--repeat）');
  if (!facts.costKnown) out.push('成本未定价：成本门未生效，「没变贵」没有依据');
  out.push('断言只覆盖 eval 里写了的属性：没写断言的行为未验证');
  return out;
}

/** 外部手写提案带的清单是不可信输入：拼错字段会造成「以为有预测，实际没有」 */
export function validateManifest(raw: unknown, source: string): ChangeManifest {
  const m = objectAt(raw, source, fail);
  onlyKeys(m, source, MANIFEST_KEYS, fail);
  if (!Array.isArray(m.evidence) || !m.evidence.every((x) => typeof x === 'string' && x !== '')) {
    fail(`${source}.evidence 应是非空字符串数组`);
  }
  const unverified = m.unverified;
  if (
    unverified !== undefined &&
    (!Array.isArray(unverified) || !unverified.every((x) => typeof x === 'string' && x !== ''))
  ) {
    fail(`${source}.unverified 应是字符串数组（可以空：确认验证范围没有缺口）`);
  }
  return {
    evidence: m.evidence,
    hypothesis: requiredText(m.hypothesis, `${source}.hypothesis`, fail),
    prediction: requiredText(m.prediction, `${source}.prediction`, fail),
    risk: requiredText(m.risk, `${source}.risk`, fail),
    ...(unverified === undefined ? {} : { unverified: unverified as string[] }),
  };
}
