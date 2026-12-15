/**
 * `harness dataset` —— 数据集资产与按行采集。
 *
 * 三个子命令：`list`（列出 `evals/datasets/` 的源数据集）、`show <name>`（看列、行、
 * 引用它的用例模板与历史采集）、`run <name>`（按数据集行逐条跑 agent 收集输出，
 * 落 `.workspace/datasets/<name>/runs/`）。采集只执行、不做断言；回答对不对由人在
 * 看板上标注 pass/fail，再把失败行回流成用例 —— 与 CLI `eval` 同一套用例/报告口径
 * 的边界：dataset 不另立判据。
 *
 * 参数校验先于凭据检查（与 eval / benchmark 同纪律）。
 */
import { randomBytes } from 'node:crypto';
import { join, relative } from 'node:path';
import type { HarnessConfig } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import {
  DATASET_NAME_RE,
  datasetsDirOf,
  listDatasets,
  loadDataset,
  readDatasetSource,
  summarizeDataset,
} from '../../evals/case/dataset.js';
import { loadEvalCases } from '../../evals/case/load.js';
import { normalizeDatasetParams } from '../../evals/dataset/params.js';
import { prepareDatasetRun, runDataset } from '../../evals/dataset/run.js';
import { readAllDatasetRuns, readDatasetRuns } from '../../evals/dataset/store.js';
import type { DatasetRun } from '../../evals/dataset/types.js';
import { csvFlag, numFlag } from '../args.js';
import { assetsOf, type CliContext } from '../context.js';
import { json, say } from '../render/output.js';
import { requireModel } from '../require-model.js';

function rawParams(ctx: CliContext): Record<string, unknown> {
  const raw: Record<string, unknown> = {};
  const only = csvFlag(ctx.flags, 'only');
  if (only !== undefined) raw.only = only;
  const concurrency = numFlag(ctx.flags, 'concurrency');
  if (concurrency !== undefined) raw.concurrency = concurrency;
  const timeoutMs = numFlag(ctx.flags, 'timeout');
  if (timeoutMs !== undefined) raw.timeoutMs = timeoutMs;
  const retries = numFlag(ctx.flags, 'retries');
  if (retries !== undefined) raw.retries = retries;
  if (ctx.agent !== undefined) raw.agent = ctx.agent;
  return raw;
}

function requireName(name: string | undefined, sub: string): string {
  if (name === undefined || name.trim() === '') {
    throw new HarnessError('config.invalid', `harness dataset ${sub} 需要数据集名（如 faq-basic）`);
  }
  const n = name.trim();
  if (!DATASET_NAME_RE.test(n)) {
    throw new HarnessError(
      'config.invalid',
      `数据集名只能用字母/数字/下划线/连字符且首字符为字母或数字（收到 "${n}"）`,
    );
  }
  return n;
}

function short(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n)}…`;
}

function listText(config: HarnessConfig): string {
  const dir = datasetsDirOf(config.evalsDir);
  const list = listDatasets(dir);
  const lines: string[] = [];
  lines.push(`数据集（${list.datasets.length}）· ${relative(config.root, dir)}`);
  for (const d of list.datasets) {
    const s = summarizeDataset(d);
    lines.push(
      `  ${s.name}  ${s.rowCount} 行  列 ${s.columns.join(',')}  指纹 ${s.fingerprint.slice(0, 12)}` +
        `${s.description !== undefined ? `  — ${s.description}` : ''}`,
    );
  }
  if (list.invalid.length > 0) {
    lines.push(`无效数据集目录（${list.invalid.length}）：`);
    for (const bad of list.invalid) lines.push(`  - ${bad.name}：${bad.reason}`);
  }
  const runs = readAllDatasetRuns(config, 10);
  if (runs.runs.length > 0) {
    lines.push('');
    lines.push(`最近采集（${runs.runs.length}）：`);
    for (const r of runs.runs) lines.push(`  ${runLine(r)}`);
  }
  if (runs.invalid.length > 0) {
    lines.push(`无效采集记录（${runs.invalid.length}）：`);
    for (const bad of runs.invalid) lines.push(`  - ${bad.name}：${bad.reason}`);
  }
  return lines.join('\n');
}

function runLine(r: DatasetRun): string {
  const ok = r.rows.filter((x) => x.status === 'ok').length;
  const failed = r.rows.filter((x) => x.status === 'failed').length;
  return (
    `${r.id}  ${r.status.padEnd(9)}  ${r.rows.length}/${r.rowKeys.length} 行` +
    `（ok ${ok} / failed ${failed}）  ${r.dataset}`
  );
}

export async function datasetCommand(
  ctx: CliContext,
  sub: string | undefined,
  arg: string | undefined,
): Promise<number> {
  const { config } = ctx;
  if (sub === 'list') {
    const dir = datasetsDirOf(config.evalsDir);
    const list = listDatasets(dir);
    const runs = readAllDatasetRuns(config, 20);
    if (ctx.flags.json !== undefined) {
      json({
        datasets: list.datasets.map(summarizeDataset),
        invalid: list.invalid,
        runs: runs.runs,
        invalidRuns: runs.invalid,
      });
    } else {
      say(listText(config));
    }
    return 0;
  }
  if (sub === 'show') {
    const name = requireName(arg, 'show');
    const dir = datasetsDirOf(config.evalsDir);
    if (readDatasetSource(dir, name) === null) {
      throw new HarnessError(
        'config.invalid',
        `没有这个数据集：${name}（在 ${relative(config.root, dir)} 下）`,
      );
    }
    const ds = loadDataset(dir, name);
    let cases: string[] = [];
    try {
      cases = [
        ...new Set(
          loadEvalCases(config.evalsDir)
            .filter((c) => c.dataset === name)
            .map((c) => c.template?.name ?? c.name),
        ),
      ].sort((a, b) => a.localeCompare(b));
    } catch {
      cases = [];
    }
    const runs = readDatasetRuns(config, name);
    if (ctx.flags.json !== undefined) {
      json({
        dataset: {
          ...summarizeDataset(ds),
          ...(ds.notes !== undefined ? { notes: ds.notes } : {}),
          rows: ds.rows.map((r) => ({ key: r.key, cells: r.cells })),
        },
        cases,
        runs: runs.runs,
        invalidRuns: runs.invalid,
      });
    } else {
      const lines: string[] = [];
      const s = summarizeDataset(ds);
      lines.push(
        `数据集 ${s.name} · ${s.rowCount} 行 · 列 ${s.columns.join(',')} · 指纹 ${s.fingerprint.slice(0, 12)}`,
      );
      if (s.description !== undefined) lines.push(`描述：${s.description}`);
      lines.push(`task 模板：${s.task}`);
      if (ds.notes !== undefined) lines.push(`备注：${short(ds.notes.replace(/\s+/g, ' '), 120)}`);
      lines.push('行：');
      for (const r of ds.rows) {
        const cells = Object.entries(r.cells)
          .filter(([k]) => k !== 'key')
          .map(([k, v]) => `${k}=${v}`)
          .join('  ');
        lines.push(`  ${r.key}  ${cells}`);
      }
      lines.push(
        `引用它的用例模板（${cases.length}）：${cases.length > 0 ? cases.join(', ') : '（无）'}`,
      );
      lines.push(`采集记录（${runs.runs.length}）：`);
      for (const r of runs.runs) lines.push(`  ${runLine(r)}`);
      for (const bad of runs.invalid) lines.push(`  - 无效 ${bad.name}：${bad.reason}`);
      lines.push('');
      lines.push(
        `源文件：${relative(config.root, ds.path)} · ${relative(config.root, ds.rowsPath)}`,
      );
      say(lines.join('\n'));
    }
    return 0;
  }
  if (sub === 'run') {
    const name = requireName(arg, 'run');
    const params = normalizeDatasetParams(rawParams(ctx));
    const datasetsDir = datasetsDirOf(config.evalsDir);
    // 数据集不存在 / 列不齐 / --only 没命中：先于凭据检查报出来
    const prepared = prepareDatasetRun(datasetsDir, name, params);
    const assets = assetsOf(ctx);
    requireModel(ctx);
    const runId = `ds-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
    const run = await runDataset({
      config,
      assets,
      name,
      params,
      requestedBy: process.env.USER ?? 'cli',
      runId,
      agent: ctx.agent,
      prepared,
      onProgress: (message) => {
        if (ctx.flags.json === undefined) say(message);
      },
    });
    if (ctx.flags.json !== undefined) json(run);
    else {
      const lines: string[] = [];
      const ok = run.rows.filter((r) => r.status === 'ok').length;
      const failed = run.rows.filter((r) => r.status === 'failed').length;
      const cancelled = run.rows.filter((r) => r.status === 'cancelled').length;
      lines.push(
        `数据集采集 ${run.id} · ${run.dataset} · 状态 ${run.status} · ` +
          `${run.rows.length}/${run.rowKeys.length} 行（ok ${ok} / failed ${failed} / cancelled ${cancelled}）`,
      );
      for (const r of run.rows) {
        const flag =
          r.status === 'ok'
            ? 'ok'
            : r.status === 'failed'
              ? `失败(${r.stopReason}${r.error !== undefined ? `: ${r.error}` : ''})`
              : '取消';
        lines.push(
          `  行 ${r.key}  ${flag}  tokens ${r.tokens}  ${r.iterations} 步  ` +
            `${r.output.replace(/\s+/g, ' ').trim() === '' ? '（无输出）' : short(r.output.replace(/\s+/g, ' ').trim(), 60)}`,
        );
      }
      if (run.error !== undefined) lines.push(`整次失败原因：${run.error}`);
      const file = relative(
        config.root,
        join(config.workspaceDir, 'datasets', name, 'runs', `${run.id}.json`),
      );
      lines.push(`采集记录已写入 ${file}`);
      say(lines.join('\n'));
    }
    return run.status === 'done' ? 0 : 1;
  }
  if (sub === undefined || sub === '') {
    throw new HarnessError('config.invalid', '用法：harness dataset <list|show <name>|run <name>>');
  }
  throw new HarnessError(
    'config.invalid',
    `dataset 没有子命令 "${sub}"（可用: list / show <name> / run <name>）`,
  );
}
