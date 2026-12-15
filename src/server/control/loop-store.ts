/**
 * 在线闭环的运行记录落盘：`.workspace/platform/loop-runs/<id>.json`。
 *
 * 每次阶段变化整份原子写（文件很小：一次运行几十个阶段）。读侧按 startedAt 排序；
 * 坏文件跳过（不因为没有历史记录就拒绝查看其它运行）。写失败只打 stderr —— 闭环
 * 本身还在内存里推进，记录缺失不改变它做过的事（资产/报告/账本另有落盘）。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HarnessConfig } from '../../config/index.js';
import { atomicWrite } from '../../util/atomic.js';
import type { LoopRun } from './loop-types.js';

export function loopRunsDir(config: Pick<HarnessConfig, 'workspaceDir'>): string {
  return join(config.workspaceDir, 'platform', 'loop-runs');
}

function safeName(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, '_');
}

function parseRun(text: string): LoopRun | null {
  let o: unknown;
  try {
    o = JSON.parse(text);
  } catch {
    return null;
  }
  if (o === null || typeof o !== 'object' || Array.isArray(o)) return null;
  const r = o as Partial<LoopRun>;
  if (
    typeof r.id !== 'string' ||
    r.id === '' ||
    typeof r.startedAt !== 'string' ||
    typeof r.requestedBy !== 'string' ||
    typeof r.status !== 'string' ||
    typeof r.rounds !== 'number' ||
    typeof r.acceptedRounds !== 'number' ||
    typeof r.costUsd !== 'number' ||
    typeof r.costKnown !== 'boolean' ||
    r.params === null ||
    typeof r.params !== 'object' ||
    !Array.isArray(r.stages)
  ) {
    return null;
  }
  return r as LoopRun;
}

export function writeLoopRun(config: Pick<HarnessConfig, 'workspaceDir'>, run: LoopRun): void {
  try {
    const dir = loopRunsDir(config);
    mkdirSync(dir, { recursive: true });
    atomicWrite(join(dir, `${safeName(run.id)}.json`), `${JSON.stringify(run, null, 2)}\n`);
  } catch (e) {
    console.error(
      JSON.stringify({
        level: 'warn',
        at: 'harness.loop',
        runId: run.id,
        error: e instanceof Error ? e.message : String(e),
      }),
    );
  }
}

export function readLoopRuns(config: Pick<HarnessConfig, 'workspaceDir'>): LoopRun[] {
  const dir = loopRunsDir(config);
  if (!existsSync(dir)) return [];
  const out: LoopRun[] = [];
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch {
    return [];
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const run = parseRun(readFileSync(join(dir, name), 'utf8'));
      if (run !== null) out.push(run);
    } catch {
      // 单份坏文件不影响其它运行记录
    }
  }
  return out.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id));
}
