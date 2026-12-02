import { AgentApp, SystemPrompt } from '@migor/agentia';
import type { AssetSet } from '../../assets/types.js';
import { findAsset } from '../../assets/types.js';
import { HarnessError } from '../../errors.js';
import { pickTuning, runSuite } from '../../evals/run/run.js';
import type { EvalCase, EvalReport } from '../../evals/types.js';
import { costOf } from '../../run/trace/cost.js';
import { ensureEndpointEnv } from '../../run/probe/endpoint.js';
import { toolkitOf } from '../propose/toolkit.js';
import type { FailureKind, JournalEntry } from '../types.js';
import type { CaseDraftOptions } from './draft.js';
import { DRAFTER_SYSTEM, type DraftFacts, parseDraft, renderDraftPrompt } from './draft-prompt.js';
import { combineReadings, draftsModel, excerptOf, type RunReading } from './draft-reading.js';

/**
 * 起草这一步的**两个动作**：让模型写断言、把一份草稿跑一遍。
 *
 * 从 `case/draft.ts` 拆出来的理由与 `patch-apply.ts` 相同：那边回答「该不该采纳」，
 * 这里回答「怎么问、怎么跑」。参数化模板（C2）让两者都多了一个形状（一条模板 × N 行），
 * 而这个形状只影响这两件事 —— 判定规则一个字都没变。
 */

/** 一次模型调用：起草。返回 null = 模型明确说写不出（不是错误） */
export async function compose(
  opts: CaseDraftOptions,
  base: EvalCase,
  entry: JournalEntry,
  red: RunReading,
  kind: FailureKind,
  variantColumns?: readonly string[],
): Promise<{
  assertions: readonly string[];
  rationale: string;
  costUsd?: number;
  costKnown: boolean;
} | null> {
  const asset = findAsset(opts.assets, entry.target);
  if (asset === undefined) {
    throw new HarnessError('asset.missing', `找不到资产 ${entry.target}`);
  }
  const facts: DraftFacts = {
    evalCase: base,
    kind,
    redFailures: red.failures,
    redExcerpt: excerptOf(base.name, red),
    target: entry.target,
    fixBefore: entry.before,
    fixAfter: entry.after,
    toolkit: toolkitOf(opts.assets, asset).names,
    ...(variantColumns === undefined ? {} : { variantColumns }),
  };
  const app = new AgentApp({
    name: 'harness-drafter',
    system: new SystemPrompt().add('role', DRAFTER_SYSTEM),
    model: draftsModel(opts.config, opts.assets, opts.agent),
    ...(Object.keys(opts.config.pricing).length > 0
      ? { priceOverrides: { ...opts.config.pricing } }
      : {}),
  });
  ensureEndpointEnv(opts.config);
  const { result } = await app.run([{ role: 'user', content: renderDraftPrompt(facts) }], {
    ...(opts.client !== undefined ? { client: opts.client } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
  });
  const c = costOf(result.trace);
  const parsed = parseDraft(result.finalText, `draft:${base.name}`);
  if (parsed === null) {
    return {
      assertions: [],
      rationale: '',
      costKnown: c !== undefined,
      ...(c !== undefined ? { costUsd: c } : {}),
    };
  }
  return {
    assertions: parsed.lines,
    rationale: parsed.rationale,
    ...(c !== undefined ? { costUsd: c } : {}),
    costKnown: c !== undefined,
  };
}

/**
 * 跑一组用例并汇总成**一个**读数。
 *
 * 单条用例时逐字等于原来的读数（无前缀、samples/passed 原样）；一组（参数化草稿的
 * 全部数据行）时 `isGreen` 的含义自然变成「每一行的每一次采样都过」—— 判定函数不用
 * 改，因为「绿」本来就是 `passed === samples`。
 */
export async function runCases(
  opts: CaseDraftOptions,
  assets: AssetSet,
  cases: readonly EvalCase[],
  extra: boolean,
): Promise<RunReading> {
  if (cases.length === 0) {
    throw new HarnessError('eval.invalid', '没有可跑的用例（参数化草稿展开后一行都不剩）');
  }
  const report: EvalReport = await runSuite({
    config: opts.config,
    assets,
    only: cases.map((c) => c.name),
    ...(opts.agent === undefined ? {} : { agent: opts.agent }),
    // 原用例已经在 `evals/` 里了，再作为 extra 传一次会撞名（加载器会拒重复）
    ...(extra ? { extraCases: cases } : {}),
    // 与起草共用同一个 client：测试注入脚本客户端时红绿跑必须也走它，否则会退到
    // 真实端点（无 key ⇒ 每一步都 error ⇒ 红绿全失败的假结论）
    ...(opts.client !== undefined ? { client: opts.client } : {}),
    ...pickTuning(opts),
  });
  return combineReadings(
    cases.map((c) => {
      const row = report.cases.find((x) => x.name === c.name);
      if (row === undefined) {
        throw new HarnessError('eval.invalid', `报告里没有 ${c.name} 的结果（不该发生）`);
      }
      return {
        key: c.template?.key ?? c.name,
        reading: {
          samples: row.samples ?? 1,
          passed: row.passedSamples ?? (row.passed ? 1 : 0),
          failures: row.failures,
        },
      };
    }),
  );
}
