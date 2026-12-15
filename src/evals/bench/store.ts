/**
 * 跑分记录的落盘与读取（`.workspace/benchmarks/<id>.json`）。
 *
 * 与 `evals/report/history.ts` 不同：那是轻量逐行账本，这里存的是整份 scorecard
 * （每臂的逐用例读数），所以一份一个文件、每次更新整份原子写。读侧坏文件不炸整页
 * （进 `invalid`），与 `store/read/reports.ts` 同一立场。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { WorkspacePaths } from '../../config/index.js';
import { atomicWrite } from '../../util/atomic.js';
import type { BenchRun } from './types.js';

export function benchDir(p: WorkspacePaths): string {
  return join(p.workspaceDir, 'benchmarks');
}

const ID_OK = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** 记录文件名白名单：不接受路径分隔符与 `..` */
export function isSafeBenchId(id: string): boolean {
  return ID_OK.test(id) && !id.includes('..');
}

/** 每臂评测报告在 `.workspace/reports/` 里的名字（`isSafeReportName` 能过） */
export function benchReportName(runId: string, armId: string): string {
  return `bench--${runId}--${armId}.json`;
}

/** 原子写一份跑分记录；写失败只出声（调用方仍拿到内存里的 run） */
export function writeBenchRun(p: WorkspacePaths, run: BenchRun): boolean {
  if (!isSafeBenchId(run.id)) return false;
  try {
    mkdirSync(benchDir(p), { recursive: true });
    atomicWrite(join(benchDir(p), `${run.id}.json`), `${JSON.stringify(run, null, 2)}\n`);
    return true;
  } catch (e) {
    console.error(
      JSON.stringify({ at: 'bench.store', error: e instanceof Error ? e.message : String(e) }),
    );
    return false;
  }
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 只校验外层形状：坏记录返回 null，由调用方决定进 invalid 还是 404 */
export function parseBenchRun(raw: unknown): BenchRun | null {
  if (!isObj(raw)) return null;
  if (typeof raw.id !== 'string' || typeof raw.createdAt !== 'string') return null;
  if (typeof raw.requestedBy !== 'string' || typeof raw.assetFingerprint !== 'string') return null;
  if (typeof raw.caseFingerprint !== 'string') return null;
  const s = raw.status;
  if (s !== 'running' && s !== 'done' && s !== 'cancelled' && s !== 'failed') return null;
  if (!Array.isArray(raw.arms) || !Array.isArray(raw.results) || !Array.isArray(raw.cases)) {
    return null;
  }
  if (!isObj(raw.params)) return null;
  return raw as unknown as BenchRun;
}

/** 8MB 上限：超过按坏记录拒掉，不读进内存再 OOM */
const MAX_BENCH_BYTES = 8 * 1024 * 1024;

export interface BenchList {
  readonly dir: string;
  readonly runs: readonly BenchRun[];
  readonly invalid: readonly { readonly name: string; readonly reason: string }[];
}

/** 列目录：新在前（`createdAt` 降序，同刻按 id 降序） */
export function readBenchRuns(p: WorkspacePaths): BenchList {
  const dir = benchDir(p);
  if (!existsSync(dir)) return { dir, runs: [], invalid: [] };
  const runs: BenchRun[] = [];
  const invalid: { name: string; reason: string }[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith('.') || !name.endsWith('.json')) continue;
    const full = join(dir, name);
    try {
      const st = statSync(full);
      if (!st.isFile()) continue;
      if (st.size > MAX_BENCH_BYTES) {
        invalid.push({ name, reason: '跑分记录超过 8MB' });
        continue;
      }
      const run = parseBenchRun(JSON.parse(readFileSync(full, 'utf8')));
      if (run === null) {
        invalid.push({ name, reason: '不像一份跑分记录（缺 id / status / arms）' });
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

export function readBenchRun(p: WorkspacePaths, id: string): BenchRun | null {
  if (!isSafeBenchId(id)) return null;
  const full = join(benchDir(p), `${id}.json`);
  if (!existsSync(full)) return null;
  try {
    const st = statSync(full);
    if (!st.isFile() || st.size > MAX_BENCH_BYTES) return null;
    return parseBenchRun(JSON.parse(readFileSync(full, 'utf8')));
  } catch {
    return null;
  }
}
