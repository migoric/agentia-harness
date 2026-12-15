/**
 * `harness benchmark` —— 同一套冻结用例上多模型 × 多 agent 同台跑分。
 *
 * 与 `eval` 共用 `runSuite`（断言/报告一字不改），差别只在「多个候选 arm 串行
 * 各跑一遍，出一张可比较的榜」。参数校验先于凭据检查（与 eval 同纪律）：参数错
 * 不该被报成「缺 key」。
 */
import { randomBytes } from 'node:crypto';
import { join, relative } from 'node:path';
import type { HarnessConfig } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import { normalizeBenchParams } from '../../evals/bench/params.js';
import { prepareBench, runBenchmark } from '../../evals/bench/run.js';
import { benchDir } from '../../evals/bench/store.js';
import type { BenchArmResult, BenchRun } from '../../evals/bench/types.js';
import { boolFlag, csvFlag, numFlag } from '../args.js';
import { assetsOf, type CliContext } from '../context.js';
import { json, say } from '../render/output.js';
import { requireModel } from '../require-model.js';

function rawParams(ctx: CliContext): Record<string, unknown> {
  const raw: Record<string, unknown> = {};
  const models = csvFlag(ctx.flags, 'models');
  if (models !== undefined) raw.models = models;
  const agents = csvFlag(ctx.flags, 'agents');
  if (agents !== undefined) raw.agents = agents;
  if (ctx.agent !== undefined) raw.agent = ctx.agent;
  const only = csvFlag(ctx.flags, 'only');
  if (only !== undefined) raw.only = only;
  const repeat = numFlag(ctx.flags, 'repeat');
  if (repeat !== undefined) raw.repeat = repeat;
  const concurrency = numFlag(ctx.flags, 'concurrency');
  if (concurrency !== undefined) raw.concurrency = concurrency;
  const timeoutMs = numFlag(ctx.flags, 'timeout');
  if (timeoutMs !== undefined) raw.timeoutMs = timeoutMs;
  const retries = numFlag(ctx.flags, 'retries');
  if (retries !== undefined) raw.retries = retries;
  if (ctx.flags.judge !== undefined) {
    if (ctx.flags.judge === true) {
      throw new HarnessError(
        'config.invalid',
        'harness benchmark 的 --judge 需要模型名（所有 arm 共用同一个判官）；不开就省略',
      );
    }
    raw.judge = ctx.flags.judge;
  }
  return raw;
}

function pad(s: string, n: number): string {
  return s.length >= n ? s : s + ' '.repeat(n - s.length);
}

function dur(ms: number | undefined): string {
  if (ms === undefined) return '—';
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

function tokText(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

function rateText(r: BenchArmResult): string {
  if (r.status === 'ok') return `${r.passed}/${r.total} ${(r.passRate * 100).toFixed(1)}%`;
  return r.status === 'failed' ? '失败' : '取消';
}

/** 榜序：通过率降序 → 成本升序 → p95 升序（与 `bestArmOf` 同一口径）；没跑成的排最后 */
function rankedOf(results: readonly BenchArmResult[]): BenchArmResult[] {
  const ok = results
    .filter((r) => r.status === 'ok')
    .sort(
      (a, b) =>
        b.passRate - a.passRate ||
        a.costUsd - b.costUsd ||
        (a.p95Ms ?? Number.MAX_SAFE_INTEGER) - (b.p95Ms ?? Number.MAX_SAFE_INTEGER) ||
        a.label.localeCompare(b.label),
    );
  return [...ok, ...results.filter((r) => r.status !== 'ok')];
}

export function renderBench(run: BenchRun, config: HarnessConfig): string {
  const lines: string[] = [];
  lines.push(
    `基准跑分 ${run.id} · ${run.cases.length} 条用例 · ${run.arms.length} 个 arm · ` +
      `用例指纹 ${run.caseFingerprint.slice(0, 12)} · 资产指纹 ${run.assetFingerprint.slice(0, 12)}`,
  );
  lines.push('');
  lines.push(
    `名次  ${pad('arm', 24)}  ${pad('通过率', 16)}  ${pad('成本', 10)}  ${pad('tokens', 7)}  p50 / p95`,
  );
  const ranked = rankedOf(run.results);
  ranked.forEach((r, i) => {
    const rank = r.status === 'ok' ? String(i + 1) : '—';
    const cost = r.costKnown ? `$${r.costUsd.toFixed(4)}` : '未知';
    lines.push(
      `${pad(rank, 4)}  ${pad(r.label, 24)}  ${pad(rateText(r), 16)}  ${pad(cost, 10)}  ` +
        `${pad(tokText(r.tokens), 7)}  ${dur(r.p50Ms)} / ${dur(r.p95Ms)}`,
    );
  });
  const best = run.results.find((r) => r.id === run.bestArm);
  if (best !== undefined) {
    lines.push(`\n最佳：${best.label}（通过率最高；同率比成本、再比 p95）`);
  }
  for (const r of ranked) {
    if (r.error !== undefined) lines.push(`- ${r.label}（${r.status}）：${r.error}`);
  }
  const file = relative(config.root, join(benchDir(config), `${run.id}.json`));
  lines.push(`\n跑分记录已写入 ${file}`);
  return lines.join('\n');
}

export async function benchmarkCommand(ctx: CliContext): Promise<number> {
  const params = normalizeBenchParams(rawParams(ctx));
  const assets = assetsOf(ctx);
  // 工程配置 / 用例错（多 agent 没给轴、--only 没命中）先于凭据检查报出来
  const prepared = prepareBench(ctx.config, assets, params);
  requireModel(ctx);
  const runId = `bench-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  const run = await runBenchmark({
    config: ctx.config,
    assets,
    params,
    requestedBy: process.env.USER ?? 'cli',
    runId,
    prepared,
  });
  if (boolFlag(ctx.flags, 'json')) json(run);
  else say(renderBench(run, ctx.config));
  // 至少一臂跑成 = 一次完成的测量（通过率不满不影响退出码）；全失败 / 取消 = 1
  return run.status === 'done' ? 0 : 1;
}
