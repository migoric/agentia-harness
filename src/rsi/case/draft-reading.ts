import { resolveDefaultModel } from '@migor/agentia';
import type { AssetSet } from '../../assets/types.js';
import type { HarnessConfig } from '../../config.js';
import { effectiveModel } from '../../run/app.js';

/**
 * 红绿双跑里的**读数**与判定 —— 从 `case/draft.ts` 拆出来（400 行守卫）。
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

/** 一条用例（或参数化模板的一行）的读数 */
export interface RowReading {
  readonly key: string;
  readonly reading: RunReading;
}

/**
 * 把多行读数合成一个 —— 参数化草稿用。
 *
 * 判据不新增：`isGreen` 仍是「passed === samples」，只是这里的样本变成了「每一行 ×
 * 每一次采样」。绿 = 这份断言在**所有数据行**上都成立；红 = 至少有一行不成立。
 * 这正是模板断言该有的语义：它对每一行都生效，漏掉一行就是把一条注定红的用例当绿的。
 *
 * 失败描述带 `[主键]` 前缀（只在多行时）：二十行的草稿失败时，人要先知道是哪一行，
 * 再谈为什么 —— 去 CSV 里数行不是诊断。
 */
export function combineReadings(rows: readonly RowReading[]): RunReading {
  const multi = rows.length > 1;
  const samples = rows.reduce((n, r) => n + r.reading.samples, 0);
  const passed = rows.reduce((n, r) => n + r.reading.passed, 0);
  const failures = rows.flatMap((r) =>
    r.reading.failures.map((f) => (multi ? `[${r.key}] ${f}` : f)),
  );
  return { samples, passed, failures };
}

/** 起草用的模型口径与提案器同源：配置 > 主 agent 自身 > 缺省（`effectiveModel` 那一份） */
export function draftsModel(config: HarnessConfig, assets: AssetSet): string {
  const main = assets.agents[0];
  return main === undefined
    ? (config.model ?? resolveDefaultModel())
    : effectiveModel(config, main);
}
