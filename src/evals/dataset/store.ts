/**
 * 数据集运行时产物的落盘与读取：
 * - 采集运行：`.workspace/datasets/<name>/runs/<runId>.json`
 * - 人工标注：`.workspace/datasets/<name>/labels/<runId>.json`
 *
 * 与 `evals/bench/store.ts` 同一立场：读侧坏文件不炸整页（进 `invalid`），
 * 写失败只出声（调用方仍拿到内存对象）；文件名白名单拒绝路径分隔符与 `..`。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { WorkspacePaths } from '../../config/index.js';
import { atomicWrite } from '../../util/atomic.js';
import { fingerprint } from '../../util/hash.js';
import { isSafeDatasetName } from '../case/dataset.js';
import type { DatasetLabels, DatasetRun, LabelsView } from './types.js';

const ID_OK = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_BYTES = 8 * 1024 * 1024;

export function isSafeRunId(id: string): boolean {
  return ID_OK.test(id) && !id.includes('..');
}

export function datasetWorkspaceDir(p: WorkspacePaths, dataset: string): string {
  return join(p.workspaceDir, 'datasets', dataset);
}

export function datasetRunsDir(p: WorkspacePaths, dataset: string): string {
  return join(datasetWorkspaceDir(p, dataset), 'runs');
}

export function datasetLabelsDir(p: WorkspacePaths, dataset: string): string {
  return join(datasetWorkspaceDir(p, dataset), 'labels');
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function warn(at: string, e: unknown): void {
  console.error(JSON.stringify({ at, error: e instanceof Error ? e.message : String(e) }));
}

export function writeDatasetRun(p: WorkspacePaths, run: DatasetRun): boolean {
  if (!isSafeDatasetName(run.dataset) || !isSafeRunId(run.id)) return false;
  try {
    mkdirSync(datasetRunsDir(p, run.dataset), { recursive: true });
    atomicWrite(
      join(datasetRunsDir(p, run.dataset), `${run.id}.json`),
      `${JSON.stringify(run, null, 2)}\n`,
    );
    return true;
  } catch (e) {
    warn('dataset.store', e);
    return false;
  }
}

export function parseDatasetRun(raw: unknown): DatasetRun | null {
  if (!isObj(raw)) return null;
  if (typeof raw.id !== 'string' || typeof raw.dataset !== 'string') return null;
  if (typeof raw.createdAt !== 'string' || typeof raw.requestedBy !== 'string') return null;
  const s = raw.status;
  if (s !== 'running' && s !== 'done' && s !== 'cancelled' && s !== 'failed') return null;
  if (typeof raw.datasetFingerprint !== 'string' || typeof raw.assetFingerprint !== 'string') {
    return null;
  }
  if (!Array.isArray(raw.rowKeys) || !Array.isArray(raw.rows) || !isObj(raw.params)) return null;
  return raw as unknown as DatasetRun;
}

export interface DatasetRunList {
  readonly dir: string;
  readonly runs: readonly DatasetRun[];
  readonly invalid: readonly { readonly name: string; readonly reason: string }[];
}

export function readDatasetRuns(p: WorkspacePaths, dataset: string): DatasetRunList {
  const dir = datasetRunsDir(p, dataset);
  if (!isSafeDatasetName(dataset) || !existsSync(dir)) return { dir, runs: [], invalid: [] };
  const runs: DatasetRun[] = [];
  const invalid: { name: string; reason: string }[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith('.') || !name.endsWith('.json')) continue;
    const full = join(dir, name);
    try {
      const st = statSync(full);
      if (!st.isFile()) continue;
      if (st.size > MAX_BYTES) {
        invalid.push({ name, reason: '采集记录超过 8MB' });
        continue;
      }
      const run = parseDatasetRun(JSON.parse(readFileSync(full, 'utf8')));
      if (run === null) {
        invalid.push({ name, reason: '不像一份采集记录（缺 id / status / rows）' });
        continue;
      }
      runs.push(run);
    } catch (e) {
      invalid.push({ name, reason: e instanceof Error ? e.message : '读取失败' });
    }
  }
  runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  return { dir, runs, invalid };
}

export function readDatasetRun(p: WorkspacePaths, dataset: string, id: string): DatasetRun | null {
  if (!isSafeDatasetName(dataset) || !isSafeRunId(id)) return null;
  const full = join(datasetRunsDir(p, dataset), `${id}.json`);
  if (!existsSync(full)) return null;
  try {
    const st = statSync(full);
    if (!st.isFile() || st.size > MAX_BYTES) return null;
    return parseDatasetRun(JSON.parse(readFileSync(full, 'utf8')));
  } catch {
    return null;
  }
}

/** 跨数据集列最近采集（`#/datasets` 总列表用）：新在前 */
export function readAllDatasetRuns(
  p: WorkspacePaths,
  limit = 20,
): { runs: DatasetRun[]; invalid: { name: string; reason: string }[] } {
  const root = join(p.workspaceDir, 'datasets');
  if (!existsSync(root)) return { runs: [], invalid: [] };
  const runs: DatasetRun[] = [];
  const invalid: { name: string; reason: string }[] = [];
  for (const dataset of readdirSync(root).sort()) {
    if (dataset.startsWith('.') || !isSafeDatasetName(dataset)) continue;
    const dir = join(root, dataset);
    if (!statSync(dir).isDirectory()) continue;
    const list = readDatasetRuns(p, dataset);
    runs.push(...list.runs);
    for (const bad of list.invalid)
      invalid.push({ name: `${dataset}/${bad.name}`, reason: bad.reason });
  }
  runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  return { runs: runs.slice(0, Math.max(1, limit)), invalid };
}

export function labelsPath(p: WorkspacePaths, dataset: string, runId: string): string {
  return join(datasetLabelsDir(p, dataset), `${runId}.json`);
}

export function labelsFingerprint(labels: DatasetLabels): string {
  return fingerprint(JSON.stringify(labels));
}

export function parseDatasetLabels(
  raw: unknown,
  dataset: string,
  runId: string,
): DatasetLabels | null {
  if (!isObj(raw)) return null;
  if (raw.dataset !== dataset || raw.runId !== runId) return null;
  if (typeof raw.updatedAt !== 'string' || !isObj(raw.labels)) return null;
  for (const v of Object.values(raw.labels)) {
    if (!isObj(v)) return null;
    if (v.verdict !== 'pass' && v.verdict !== 'fail' && v.verdict !== 'unlabeled') return null;
    if (typeof v.by !== 'string' || typeof v.at !== 'string') return null;
  }
  return raw as unknown as DatasetLabels;
}

export function readDatasetLabels(
  p: WorkspacePaths,
  dataset: string,
  runId: string,
): DatasetLabels | null {
  if (!isSafeDatasetName(dataset) || !isSafeRunId(runId)) return null;
  const full = labelsPath(p, dataset, runId);
  if (!existsSync(full)) return null;
  try {
    const st = statSync(full);
    if (!st.isFile() || st.size > MAX_BYTES) return null;
    return parseDatasetLabels(JSON.parse(readFileSync(full, 'utf8')), dataset, runId);
  } catch {
    return null;
  }
}

export function labelsView(p: WorkspacePaths, dataset: string, runId: string): LabelsView {
  const labels = readDatasetLabels(p, dataset, runId);
  if (labels === null) return { labels: {}, fingerprint: '' };
  return { labels: labels.labels, fingerprint: labelsFingerprint(labels) };
}

export function writeDatasetLabels(p: WorkspacePaths, labels: DatasetLabels): boolean {
  if (!isSafeDatasetName(labels.dataset) || !isSafeRunId(labels.runId)) return false;
  try {
    mkdirSync(datasetLabelsDir(p, labels.dataset), { recursive: true });
    atomicWrite(
      labelsPath(p, labels.dataset, labels.runId),
      `${JSON.stringify(labels, null, 2)}\n`,
    );
    return true;
  } catch (e) {
    warn('dataset.store', e);
    return false;
  }
}
