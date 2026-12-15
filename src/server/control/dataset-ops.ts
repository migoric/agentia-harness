/**
 * 数据集采集结果的人工标注与失败行回流（`evals/<name>.md`）。
 *
 * 标注用**整份替换 + 指纹乐观锁**：两个人同时改同一份标注，后保存的那个会被 409 拦下，
 * 而不是静默覆盖前一个人的判断。回流只把「人已经判定 fail 的行」或显式 `keys` 指定的行
 * 写成用例，且生成的名字撞车时带 run 后缀、再撞就 409 —— 绝不覆盖已有用例。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { HarnessConfig } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import { loadEvalCases } from '../../evals/case/load.js';
import {
  isSafeRunId,
  labelsFingerprint,
  readDatasetLabels,
  readDatasetRun,
  writeDatasetLabels,
} from '../../evals/dataset/store.js';
import type {
  DatasetLabels,
  DatasetRowResult,
  DatasetRun,
  LabelChange,
  LabelVerdict,
  RowLabel,
} from '../../evals/dataset/types.js';
import { withRsiLock } from '../../rsi/record/lock-guard.js';

function rel(config: HarnessConfig, file: string): string {
  return relative(config.root, file).split(sep).join('/');
}

export interface SaveLabelsResult {
  readonly changed: number;
  readonly labels: Readonly<Record<string, RowLabel>>;
  readonly fingerprint: string;
  readonly updatedAt: string;
}

function changesOf(v: unknown): LabelChange[] {
  if (!Array.isArray(v) || v.length === 0) {
    throw new HarnessError('control.invalid', 'changes 必须是非空数组（[{key, verdict, note?}]）');
  }
  return v.map((raw) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new HarnessError('control.invalid', 'changes 里每一项必须是对象');
    }
    const o = raw as Record<string, unknown>;
    const key = typeof o.key === 'string' ? o.key.trim() : '';
    if (key === '') throw new HarnessError('control.invalid', 'changes 里的 key 必须是非空字符串');
    const verdict = o.verdict;
    if (verdict !== 'pass' && verdict !== 'fail' && verdict !== 'unlabeled') {
      throw new HarnessError('control.invalid', 'verdict 只能是 pass / fail / unlabeled');
    }
    if (o.note !== undefined && o.note !== null && typeof o.note !== 'string') {
      throw new HarnessError('control.invalid', 'note 必须是字符串或 null');
    }
    return {
      key,
      verdict: verdict as LabelVerdict,
      ...(o.note !== undefined ? { note: o.note as string | null } : {}),
    };
  });
}

export function saveDatasetLabels(
  config: HarnessConfig,
  input: {
    readonly name: string;
    readonly runId: string;
    readonly changes?: unknown;
    readonly fingerprint?: unknown;
    readonly by: string;
  },
): SaveLabelsResult {
  const { name, runId, by } = input;
  if (!isSafeRunId(runId)) {
    throw new HarnessError('control.invalid', `非法的 runId：${runId}`);
  }
  const run = readDatasetRun(config, name, runId);
  if (run === null) throw new HarnessError('control.not_found', `没有这条采集记录：${runId}`);
  const changes = changesOf(input.changes);
  const validKeys = new Set(run.rowKeys);
  for (const c of changes) {
    if (!validKeys.has(c.key)) {
      throw new HarnessError(
        'control.conflict',
        `行 "${c.key}" 不在这次采集里（行有：${run.rowKeys.join(', ')}）`,
      );
    }
  }
  const prev = readDatasetLabels(config, name, runId);
  const prevFp = prev === null ? '' : labelsFingerprint(prev);
  if (
    typeof input.fingerprint === 'string' &&
    input.fingerprint !== '' &&
    input.fingerprint !== prevFp
  ) {
    throw new HarnessError(
      'control.conflict',
      '标注在打开之后被改过（指纹不符）—— 重新加载后再保存',
    );
  }
  const merged: Record<string, RowLabel> = { ...(prev?.labels ?? {}) };
  const at = new Date().toISOString();
  for (const c of changes) {
    const old = merged[c.key];
    const nextNote =
      c.note === undefined ? old?.note : c.note === null ? undefined : c.note.trim() || undefined;
    merged[c.key] = {
      verdict: c.verdict,
      ...(nextNote !== undefined ? { note: nextNote } : {}),
      by,
      at,
    };
  }
  const next: DatasetLabels = { dataset: name, runId, labels: merged, updatedAt: at };
  if (!writeDatasetLabels(config, next)) {
    throw new HarnessError('control.conflict', '标注写入失败（检查 .workspace/datasets 是否可写）');
  }
  return {
    changed: changes.length,
    labels: merged,
    fingerprint: labelsFingerprint(next),
    updatedAt: at,
  };
}

export interface HarvestRowsResult {
  readonly created: readonly {
    readonly name: string;
    readonly file: string;
    readonly key: string;
  }[];
  readonly dataset: string;
  readonly runId: string;
}

function safePart(s: string): string {
  const out = s
    .replace(/[^A-Za-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return out === '' ? 'row' : out;
}

function excerpt(s: string): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length <= 80 ? one : `${one.slice(0, 80)}…`;
}

function datasetCaseText(caseName: string, run: DatasetRun, row: DatasetRowResult): string {
  const flag = row.error !== undefined ? `${row.status}: ${row.error}` : row.status;
  return [
    '---',
    `name: ${caseName}`,
    'expect_ok: true',
    `# 来源 dataset: ${run.dataset} · run ${run.id} · 行 ${row.key}`,
    `# 采集（${flag}）: ${excerpt(row.output)}`,
    '# 人工标注为 fail；断言只有 expect_ok，请补结果类断言（expect_contains / expect_effects 等）',
    '---',
    '',
    row.task.trim(),
    '',
  ].join('\n');
}

export function harvestDatasetRows(
  config: HarnessConfig,
  input: {
    readonly name: string;
    readonly runId: string;
    readonly keys?: unknown;
    readonly by?: string;
  },
): HarvestRowsResult {
  const { name, runId } = input;
  if (!isSafeRunId(runId)) {
    throw new HarnessError('control.invalid', `非法的 runId：${runId}`);
  }
  const run = readDatasetRun(config, name, runId);
  if (run === null) throw new HarnessError('control.not_found', `没有这条采集记录：${runId}`);
  let keys: string[];
  if (input.keys !== undefined) {
    if (
      !Array.isArray(input.keys) ||
      input.keys.length === 0 ||
      input.keys.some((k) => typeof k !== 'string' || k.trim() === '')
    ) {
      throw new HarnessError(
        'control.invalid',
        'keys 必须是非空字符串数组（要按标注回流就省略 keys）',
      );
    }
    keys = [...new Set((input.keys as string[]).map((k) => k.trim()))];
    for (const key of keys) {
      if (!run.rowKeys.includes(key)) {
        throw new HarnessError(
          'control.conflict',
          `行 "${key}" 不在这次采集里（行有：${run.rowKeys.join(', ')}）`,
        );
      }
    }
  } else {
    const labels = readDatasetLabels(config, name, runId);
    keys = run.rowKeys.filter((k) => labels?.labels[k]?.verdict === 'fail');
    if (keys.length === 0) {
      throw new HarnessError(
        'control.invalid',
        '没有已标 fail 的行可回流：先保存 pass/fail 标注，或用 keys 指定要回流哪些行',
      );
    }
  }
  const rowsByKey = new Map(run.rows.map((r) => [r.key, r]));
  return withRsiLock(config, 'web dataset harvest', () => {
    let existing: Set<string>;
    try {
      existing = new Set(loadEvalCases(config.evalsDir).map((c) => c.name));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new HarnessError('control.invalid', `现有用例集读不出来：${msg}`);
    }
    mkdirSync(config.evalsDir, { recursive: true });
    const created: { name: string; file: string; key: string }[] = [];
    const tail = safePart(runId).slice(-6);
    for (const key of keys) {
      const row = rowsByKey.get(key);
      if (row === undefined) {
        throw new HarnessError(
          'control.not_found',
          `这次采集里没有行 "${key}" 的结果（取消/中断时没跑完）`,
        );
      }
      const base = `${name}-${safePart(key)}`;
      const candidates = [base, `${base}-${tail}`];
      const picked = candidates.find(
        (n) => !existing.has(n) && !existsSync(join(config.evalsDir, `${n}.md`)),
      );
      if (picked === undefined) {
        throw new HarnessError(
          'control.conflict',
          `回流生成的用例名 "${base}"（及其带 run 后缀的变体）已存在 —— 重命名已有用例或换一次采集`,
        );
      }
      const file = join(config.evalsDir, `${picked}.md`);
      try {
        writeFileSync(file, datasetCaseText(picked, run, row), { encoding: 'utf8', flag: 'wx' });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        throw new HarnessError('control.conflict', `写用例失败 ${rel(config, file)}：${msg}`);
      }
      existing.add(picked);
      created.push({ name: picked, file: rel(config, file), key });
    }
    return { created, dataset: name, runId };
  });
}
