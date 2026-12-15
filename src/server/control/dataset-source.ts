/**
 * 数据集源资产的操作面：列表 / 详情 / 新建与保存（`evals/datasets/<name>/`）。
 *
 * 写路径持工作区锁：源数据集一改，所有 `dataset:` 引用它的用例指纹跟着变。
 * 资产层抛 `eval.invalid`（库/CLI 口径，HTTP 映射 500），这里按操作面语义翻译成
 * `control.invalid` / `control.not_found` / `control.conflict` —— 否则「你写的数据集
 * 不合法」会被报成服务端故障。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { HarnessConfig } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import {
  DATASET_NAME_RE,
  type Dataset,
  type DatasetSummary,
  datasetSourceFingerprint,
  datasetsDirOf,
  listDatasets,
  loadDataset,
  parseDataset,
  readDatasetSource,
  renderDatasetMd,
  summarizeDataset,
} from '../../evals/case/dataset.js';
import { loadEvalCases } from '../../evals/case/load.js';
import { readDatasetRuns } from '../../evals/dataset/store.js';
import type { DatasetRun } from '../../evals/dataset/types.js';
import { withRsiLock } from '../../rsi/record/lock-guard.js';
import { atomicWrite } from '../../util/atomic.js';

function rel(config: HarnessConfig, file: string): string {
  return relative(config.root, file).split(sep).join('/');
}

function asControl(e: unknown, prefix: string): HarnessError {
  if (e instanceof HarnessError)
    return new HarnessError('control.invalid', `${prefix}${e.message}`);
  return new HarnessError(
    'control.invalid',
    `${prefix}${e instanceof Error ? e.message : String(e)}`,
  );
}

export interface DatasetSourceInput {
  readonly name?: unknown;
  readonly description?: unknown;
  readonly task?: unknown;
  readonly rows?: unknown;
  readonly notes?: unknown;
  readonly fingerprint?: unknown;
  readonly create?: unknown;
}

function optionalText(v: unknown, field: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') {
    throw new HarnessError('control.invalid', `${field} 必须是字符串`);
  }
  return v;
}

export interface DatasetSourceResult {
  readonly name: string;
  readonly file: string;
  readonly created: boolean;
  readonly fingerprint: string;
  readonly dataset: DatasetSummary;
  readonly task: string;
  readonly notes?: string | undefined;
}

export function saveDatasetSource(
  config: HarnessConfig,
  input: DatasetSourceInput,
): DatasetSourceResult {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name === '') throw new HarnessError('control.invalid', '需要 name（数据集名）');
  if (!DATASET_NAME_RE.test(name)) {
    throw new HarnessError(
      'control.invalid',
      `数据集名只能用字母/数字/下划线/连字符且首字符为字母或数字（收到 "${name}"）`,
    );
  }
  const task = optionalText(input.task, 'task') ?? '';
  const rowsText = optionalText(input.rows, 'rows') ?? '';
  if (task.trim() === '') throw new HarnessError('control.invalid', '需要 task（每行任务模板）');
  if (rowsText.trim() === '') throw new HarnessError('control.invalid', '需要 rows（CSV 文本）');
  const description = optionalText(input.description, 'description');
  const notes = optionalText(input.notes, 'notes');
  const create = input.create === true;
  const mdText = renderDatasetMd({
    name,
    ...(description !== undefined ? { description } : {}),
    task,
    ...(notes !== undefined ? { notes } : {}),
  });
  const datasetsDir = datasetsDirOf(config.evalsDir);
  return withRsiLock(config, 'web dataset save', () => {
    const dir = join(datasetsDir, name);
    const current = readDatasetSource(datasetsDir, name);
    if (create) {
      if (current !== null) {
        throw new HarnessError('control.conflict', `数据集 "${name}" 已存在`);
      }
    } else {
      if (current === null) {
        throw new HarnessError('control.not_found', `没有这个数据集：${name}`);
      }
      if (typeof input.fingerprint !== 'string' || input.fingerprint !== current.fingerprint) {
        throw new HarnessError(
          'control.conflict',
          '数据集在打开之后被改过（指纹不符）—— 重新加载后再保存',
        );
      }
    }
    let parsed: Dataset;
    try {
      parsed = parseDataset(name, mdText, rowsText, dir);
    } catch (e) {
      throw asControl(e, '数据集校验失败：');
    }
    mkdirSync(dir, { recursive: true });
    if (create) {
      writeFileSync(join(dir, 'DATASET.md'), mdText, { encoding: 'utf8', flag: 'wx' });
      writeFileSync(join(dir, 'rows.csv'), rowsText, { encoding: 'utf8', flag: 'wx' });
    } else {
      atomicWrite(join(dir, 'DATASET.md'), mdText);
      atomicWrite(join(dir, 'rows.csv'), rowsText);
    }
    return {
      name,
      file: rel(config, dir),
      created: create,
      fingerprint: datasetSourceFingerprint(mdText, rowsText),
      dataset: summarizeDataset(parsed),
      task: parsed.task,
      ...(parsed.notes !== undefined ? { notes: parsed.notes } : {}),
    };
  });
}

function loadOrExplain(datasetsDir: string, name: string): Dataset {
  if (!DATASET_NAME_RE.test(name)) {
    throw new HarnessError(
      'control.invalid',
      `数据集名只能用字母/数字/下划线/连字符且首字符为字母或数字（收到 "${name}"）`,
    );
  }
  const mdPath = join(datasetsDir, name, 'DATASET.md');
  if (!existsSync(mdPath)) {
    throw new HarnessError('control.not_found', `没有这个数据集：${name}`);
  }
  try {
    return loadDataset(datasetsDir, name);
  } catch (e) {
    throw asControl(e, '数据集校验失败：');
  }
}

export function listDatasetItems(config: HarnessConfig): {
  datasets: DatasetSummary[];
  invalid: { name: string; reason: string }[];
} {
  const list = listDatasets(datasetsDirOf(config.evalsDir));
  return { datasets: list.datasets.map(summarizeDataset), invalid: [...list.invalid] };
}

export interface DatasetDetailResponse {
  readonly dataset: DatasetSummary & {
    readonly notes?: string | undefined;
    readonly rows: readonly {
      readonly key: string;
      readonly cells: Readonly<Record<string, string>>;
    }[];
  };
  /** 源文件视角：保存（PUT）用的文件指纹与 rows.csv 原文（表单原样回写） */
  readonly source: { readonly fingerprint: string; readonly rowsText: string };
  /** 引用了这个数据集的用例模板名（展开行按模板去重） */
  readonly cases: readonly string[];
  readonly runs: readonly DatasetRun[];
  readonly invalidRuns: readonly { readonly name: string; readonly reason: string }[];
}

export function getDatasetDetail(config: HarnessConfig, name: string): DatasetDetailResponse {
  const datasetsDir = datasetsDirOf(config.evalsDir);
  const ds = loadOrExplain(datasetsDir, name);
  const src = readDatasetSource(datasetsDir, name);
  let cases: string[] = [];
  try {
    const names = new Set<string>();
    for (const c of loadEvalCases(config.evalsDir)) {
      if (c.dataset === name) names.add(c.template?.name ?? c.name);
    }
    cases = [...names].sort((a, b) => a.localeCompare(b));
  } catch {
    cases = [];
  }
  const runs = readDatasetRuns(config, name);
  return {
    dataset: {
      ...summarizeDataset(ds),
      ...(ds.notes !== undefined ? { notes: ds.notes } : {}),
      rows: ds.rows.map((r) => ({ key: r.key, cells: r.cells })),
    },
    source: {
      fingerprint: src?.fingerprint ?? ds.fingerprint,
      rowsText: src?.rowsText ?? '',
    },
    cases,
    runs: runs.runs,
    invalidRuns: runs.invalid,
  };
}
