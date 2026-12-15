/**
 * 数据集 —— `evals/datasets/<name>/` 下的行式样本资产：`DATASET.md`（元数据 + 每行任务模板）
 * 加 `rows.csv`（第一列主键，其余列是数据）。
 *
 * 与 `variants` 的分工：
 * - `variants: data.csv` 是**用例私有**的 CSV，相对用例文件引用，只为展开那一条模板服务；
 * - `dataset: refunds` 是**仓库级共享资产**：一组人维护的数据行，多个用例模板、采集运行、
 *   人工标注都挂在同一份数据集上。行改了，所有引用它的用例指纹一起变。
 *
 * 两条刻意的纪律：
 * 1. 数据集**只存行**（列 + 数据），断言只写在用例模板里 —— 数据里塞断言会让「改一行数据」
 *    同时改掉判定标准，而人只会以为自己在补样本。
 * 2. 加载期校验到列：`task` 里的每个 `{{列}}` 必须在 `rows.csv` 里存在，主键不能重复、
 *    不能为空表 —— 这三类错的共同症状都是「跑完才发现整批数据都在测字面量或互相覆盖」。
 *
 * 运行时产物（采集运行、人工标注）**不在仓库里**：落 `.workspace/datasets/`（见
 * `evals/dataset/store.ts`），这里只管可手写、可进 git 的源资产。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { HarnessError } from '../../errors.js';
import { parseFrontmatter, scalar } from '../../util/frontmatter.js';
import { fingerprint } from '../../util/hash.js';
import { parseCsv, type VariantRow } from './variants.js';

export const DATASET_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** DATASET.md frontmatter 只认这三个键：多写一个拼错的字段不能被静默忽略 */
const DATASET_KEYS: readonly string[] = ['name', 'description', 'task'];

export interface Dataset {
  readonly name: string;
  readonly description?: string | undefined;
  /** 每行任务模板（`{{列名}}` 引用 rows.csv 的列）—— 采集运行按行渲染它 */
  readonly task: string;
  /** DATASET.md 正文（可选说明） */
  readonly notes?: string | undefined;
  readonly columns: readonly string[];
  readonly rows: readonly VariantRow[];
  /**
   * 数据集指纹：task + 列 + 全部行（不含 description / notes —— 改说明不改采样口径）。
   * 展开后的用例已把行值折进各自指纹；这个值用于「这次采集对应哪版数据」。
   */
  readonly fingerprint: string;
  readonly dir: string;
  readonly path: string;
  readonly rowsPath: string;
}

export interface DatasetSummary {
  readonly name: string;
  readonly description?: string | undefined;
  readonly task: string;
  readonly columns: readonly string[];
  readonly rowCount: number;
  readonly fingerprint: string;
  readonly dir: string;
  readonly path: string;
  readonly rowsPath: string;
}

export function datasetsDirOf(evalsDir: string): string {
  return join(evalsDir, 'datasets');
}

/**
 * 从用例文件路径推断数据集目录（缺省 `<evals>/datasets`）。
 *
 * 只给「没拿到 config 的调用方」兜底：真实入口（loadEvalCases / web 校验 / 起草）
 * 都显式传 `datasetsDirOf(config.evalsDir)`，因为 `evals` 目录名可配。
 */
export function datasetsDirForCase(casePath: string): string {
  let dir = dirname(resolve(casePath));
  while (true) {
    const name = basename(dir);
    if (name === 'evals') return join(dir, 'datasets');
    const up = dirname(dir);
    if (up === dir) return join(dirname(resolve(casePath)), 'datasets');
    dir = up;
  }
}

export function isSafeDatasetName(name: string): boolean {
  return DATASET_NAME_RE.test(name);
}

/** 源资产指纹（DATASET.md + rows.csv 原文）：web 保存源数据集时的乐观锁 */
export function datasetSourceFingerprint(mdText: string, rowsText: string): string {
  return fingerprint(`${mdText}\n--rows--\n${rowsText}`);
}

export interface DatasetSource {
  readonly mdText: string;
  readonly rowsText: string;
  readonly fingerprint: string;
}

export function readDatasetSource(datasetsDir: string, name: string): DatasetSource | null {
  if (!isSafeDatasetName(name)) return null;
  const dir = join(datasetsDir, name);
  const mdPath = join(dir, 'DATASET.md');
  const rowsPath = join(dir, 'rows.csv');
  if (!existsSync(mdPath) || !existsSync(rowsPath)) return null;
  const mdText = readFileSync(mdPath, 'utf8');
  const rowsText = readFileSync(rowsPath, 'utf8');
  return { mdText, rowsText, fingerprint: datasetSourceFingerprint(mdText, rowsText) };
}

/** 解析一份源资产（内存文本，不写盘）：web 预览/保存与测试共用同一条校验路径 */
export function parseDataset(
  name: string,
  mdText: string,
  rowsText: string,
  dir = join('evals', 'datasets', name),
): Dataset {
  if (!isSafeDatasetName(name)) {
    throw new HarnessError(
      'eval.invalid',
      `数据集名只能用字母/数字/下划线/连字符且首字符为字母或数字（收到 "${name}"）`,
    );
  }
  const mdPath = join(dir, 'DATASET.md');
  const rowsPath = join(dir, 'rows.csv');
  let fm: ReturnType<typeof parseFrontmatter>;
  try {
    fm = parseFrontmatter(mdText, mdPath);
  } catch (e) {
    throw new HarnessError('eval.invalid', e instanceof Error ? e.message : String(e));
  }
  for (const key of Object.keys(fm.data)) {
    if (!DATASET_KEYS.includes(key)) {
      throw new HarnessError(
        'eval.invalid',
        `${mdPath}: 不认识的 DATASET.md 字段 "${key}"（只认 ${DATASET_KEYS.join(' / ')}）`,
      );
    }
  }
  const declared = scalar(fm, 'name', mdPath);
  if (declared !== undefined && declared.trim() !== '' && declared.trim() !== name) {
    throw new HarnessError(
      'eval.invalid',
      `${mdPath}: DATASET.md 里的 name "${declared.trim()}" 与目录名 "${name}" 不一致（用例按目录名引用）`,
    );
  }
  const task = (scalar(fm, 'task', mdPath) ?? '').trim();
  if (task === '') {
    throw new HarnessError(
      'eval.invalid',
      `${mdPath}: 缺少 task（每行任务模板，用 {{列名}} 引用 rows.csv 的列）—— 没有它无法按行采集`,
    );
  }
  const description = scalar(fm, 'description', mdPath)?.trim();
  const rows = parseCsv(rowsText, `${rowsPath}`);
  if (rows.length === 0) {
    throw new HarnessError(
      'eval.invalid',
      `${rowsPath}: 只有表头没有数据行 —— 数据集至少要一行样本`,
    );
  }
  const columns = Object.keys(rows[0]?.cells ?? {});
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.key)) {
      throw new HarnessError(
        'eval.invalid',
        `${rowsPath}: 第一列的值 "${row.key}" 重复 —— 行主键必须唯一（它进用例名与标注键）`,
      );
    }
    seen.add(row.key);
  }
  // 任务模板里的占位符必须落在列上：写错列名会让每一行都带着字面量 `{{x}}` 去跑
  for (const m of task.matchAll(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g)) {
    const col = m[1] ?? '';
    if (!(col in (rows[0]?.cells ?? {}))) {
      throw new HarnessError(
        'eval.invalid',
        `${mdPath}: task 里的占位符 "{{${col}}}" 不在 rows.csv 的列里（列有：${columns.join(', ')}）`,
      );
    }
  }
  const notes = fm.body.trim();
  const fp = fingerprint(
    JSON.stringify({
      task,
      columns,
      rows: rows.map((r) => [r.key, r.cells]),
    }),
  );
  return {
    name,
    ...(description !== undefined && description !== '' ? { description } : {}),
    task,
    ...(notes !== '' ? { notes } : {}),
    columns,
    rows,
    fingerprint: fp,
    dir,
    path: mdPath,
    rowsPath,
  };
}

export function loadDataset(datasetsDir: string, name: string): Dataset {
  if (!isSafeDatasetName(name)) {
    throw new HarnessError(
      'eval.invalid',
      `数据集名只能用字母/数字/下划线/连字符且首字符为字母或数字（收到 "${name}"）`,
    );
  }
  const dir = join(datasetsDir, name);
  const mdPath = join(dir, 'DATASET.md');
  const rowsPath = join(dir, 'rows.csv');
  if (!existsSync(mdPath)) {
    throw new HarnessError(
      'eval.invalid',
      `读不到数据集 "${name}"：缺 ${mdPath}（数据集放 evals/datasets/<name>/DATASET.md + rows.csv）`,
    );
  }
  if (!existsSync(rowsPath)) {
    throw new HarnessError('eval.invalid', `读不到数据集 "${name}" 的 rows.csv：${rowsPath}`);
  }
  return parseDataset(name, readFileSync(mdPath, 'utf8'), readFileSync(rowsPath, 'utf8'), dir);
}

export interface DatasetList {
  readonly datasets: readonly Dataset[];
  readonly invalid: readonly { readonly name: string; readonly reason: string }[];
}

/** 列 `evals/datasets/`：坏数据集进 invalid（不炸整页/整条命令），与报告读侧同一立场 */
export function listDatasets(datasetsDir: string): DatasetList {
  if (!existsSync(datasetsDir)) return { datasets: [], invalid: [] };
  const datasets: Dataset[] = [];
  const invalid: { name: string; reason: string }[] = [];
  for (const name of readdirSync(datasetsDir).sort()) {
    if (name.startsWith('.')) continue;
    const dir = join(datasetsDir, name);
    if (!statSync(dir).isDirectory()) continue;
    try {
      datasets.push(loadDataset(datasetsDir, name));
    } catch (e) {
      invalid.push({ name, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  return { datasets, invalid };
}

export function summarizeDataset(d: Dataset): DatasetSummary {
  return {
    name: d.name,
    ...(d.description !== undefined ? { description: d.description } : {}),
    task: d.task,
    columns: d.columns,
    rowCount: d.rows.length,
    fingerprint: d.fingerprint,
    dir: d.dir,
    path: d.path,
    rowsPath: d.rowsPath,
  };
}

/** 把一行的值填进任务模板（列缺失在加载期已拦，这里是最后一道保险） */
export function renderDatasetTask(dataset: Dataset, row: VariantRow): string {
  return dataset.task.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_m, col: string) => {
    const v = row.cells[col];
    if (v === undefined) {
      throw new HarnessError(
        'eval.invalid',
        `数据集 "${dataset.name}" 的占位符 "{{${col}}}" 在行 "${row.key}" 里没有值`,
      );
    }
    return v;
  });
}

function yamlScalar(value: string): string {
  if (value.includes('\n') || value.includes('\r')) {
    throw new HarnessError('eval.invalid', 'DATASET.md 的 name / description / task 不能换行');
  }
  // 含「 #」会被当行尾注释、以 [ 开头会被当行内数组、以引号开头会被 unquote 吃掉 —— 统一加双引号
  const needQuote =
    value.startsWith('[') ||
    value.startsWith('"') ||
    value.startsWith("'") ||
    /(^|\s)#/.test(value);
  return needQuote ? `"${value}"` : value;
}

export function renderDatasetMd(meta: {
  readonly name: string;
  readonly description?: string | undefined;
  readonly task: string;
  readonly notes?: string | undefined;
}): string {
  const head = ['---', `name: ${yamlScalar(meta.name)}`];
  if (meta.description !== undefined && meta.description.trim() !== '') {
    head.push(`description: ${yamlScalar(meta.description.trim())}`);
  }
  head.push(`task: ${yamlScalar(meta.task.trim())}`, '---', '');
  const notes = meta.notes?.trim() ?? '';
  return `${[...head, notes].join('\n').replace(/\n+$/, '')}\n`;
}
