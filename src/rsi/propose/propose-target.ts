/**
 * 「改谁」与「用哪个模型」—— 从 `propose.ts` 搬出来（单文件 400 行守卫）。
 *
 * 搬得动的理由是这两件事与「怎么问模型」正交：它们只读资产表与配置，一次模型调用
 * 都不发生。放在 `LlmProposer` 里当私有方法时，并行化那次改动把它们和调度夹在同一
 * 个类里，读的人得先跳过 50 行寻址逻辑才看得见「并行怎么派」。
 */

import { resolveDefaultModel } from '@migor/agentia';
import { type Asset, type AssetSet, findAsset } from '../../assets/types.js';
import type { HarnessConfig } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import { effectiveModel } from '../../run/assembly/app.js';
import type { FailureMode } from '../types.js';
import { targetCandidates } from './targets.js';

/** 选定的目标：改哪个资产、它的当前正文、选它的理由 */
export interface PickedTarget {
  readonly key: string;
  readonly body: string;
  readonly why: string;
  readonly asset: Asset;
}

export interface PickTargetInput {
  readonly assets: AssetSet;
  /** 构造者要改的主 agent 名（`targets` 为空时的回退目标） */
  readonly agent?: string | undefined;
  /** 本轮**已经试过、不要再选**的目标 */
  readonly avoidTargets?: readonly string[] | undefined;
}

/**
 * 选改谁 —— **按数据选**，并且可以被排除列表推着往下走。
 *
 * 候选表由 `targets.ts` 给出（技能/子 agent 在前，主 agent 在最后）。这里只做
 * 「取第一个没被排除的」这一步，顺序语义全部留在那一处 —— 两处各排一次序，迟早
 * 会有一处先改而另一处不改。
 */
export function pickTarget(ctx: PickTargetInput, mode: FailureMode): PickedTarget {
  const avoid = new Set(ctx.avoidTargets ?? []);
  const candidates = targetCandidates({
    mode,
    assets: ctx.assets,
    ...(ctx.agent !== undefined ? { agent: ctx.agent } : {}),
  });
  const hit = candidates.find((c) => !avoid.has(c.key));
  if (hit !== undefined) {
    const asset = findAsset(ctx.assets, hit.key);
    if (asset === undefined) throw new HarnessError('asset.missing', `找不到资产 ${hit.key}`);
    return { key: hit.key, body: hit.body, why: hit.why, asset };
  }
  if (candidates.length === 0) {
    throw new HarnessError('asset.missing', '没有任何 agent 资产可改');
  }
  // 有候选但全在排除列表里：这是调用方的编排问题，不该静默产出一个重复提案
  throw new HarnessError(
    'rsi.no_signal',
    `可改的目标都已试过（${[...avoid].join(', ')}），这个模式没有别的可改`,
  );
}

/**
 * 提案器与主 agent 用同一个模型口径。此前它只认构造参数的 `model`，
 * CLI 从来不传 ⇒ 非 Anthropic 工程里提案器偷偷用 `claude-opus-5`，
 * 既打错端点模型名，又按 Opus 单价记账（与技能子循环踩过的是同一个坑）。
 */
export function proposerModel(
  config: HarnessConfig,
  assets: AssetSet,
  agent: string | undefined,
  override: string | undefined,
): string {
  if (override !== undefined) return override;
  const picked =
    agent !== undefined ? assets.agents.find((a) => a.name === agent) : assets.agents[0];
  return picked === undefined
    ? (config.model ?? resolveDefaultModel())
    : effectiveModel(config, picked);
}
