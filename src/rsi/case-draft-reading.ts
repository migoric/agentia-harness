import { resolveDefaultModel } from '@migor/agentia';
import type { AssetSet } from '../assets/types.js';
import type { HarnessConfig } from '../config.js';
import { effectiveModel } from '../run/app.js';

/**
 * 红绿双跑里的**读数**与判定 —— 从 `case-draft.ts` 拆出来（400 行守卫）。
 *
 * 这里的东西都有一个共同点：只吃「跑了什么、过了几次」，不碰模型、不碰磁盘。
 * 所以它能在测试里单独钉，也不会与编排层互相拖行数。
 */

/** 一次跑分的读数（只有判定要用的三个数） */
export interface RunReading {
  readonly samples: number;
  readonly passed: number;
  readonly failures: readonly string[];
}

/** 全部采样都过才算绿。红绿判定要的是「必红 / 必绿」，不是「过半」 */
export function isGreen(r: RunReading): boolean {
  return r.passed === r.samples && r.samples > 0;
}

/** 修复前的失败摘要（起草提示词里那一句） */
export function excerptOf(name: string, r: RunReading): string {
  return r.failures.length === 0 ? '' : `（${name} 修复前失败：${r.failures[0]}）`;
}

/** 起草用的模型口径与提案器同源：配置 > 主 agent 自身 > 缺省（`effectiveModel` 那一份） */
export function draftsModel(config: HarnessConfig, assets: AssetSet): string {
  const main = assets.agents[0];
  return main === undefined
    ? (config.model ?? resolveDefaultModel())
    : effectiveModel(config, main);
}
