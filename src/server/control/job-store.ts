/**
 * 任务记录的落盘：`.workspace/jobs/<id>.json`。
 *
 * 以前 job 只在内存里（重启列表清空）。操作台变成在线闭环之后不行了：闭环的每一段
 * 都是 job，重启后至少要能回答「上次跑到哪、花了多少、产出哪份报告」。
 *
 * 只落**终态快照**，不做恢复协议：重启时仍是 queued / running 的记录一律标成
 * `failed` + `job.interrupted`，不自动重跑。原因是写路径的账本在 RSI 的 journal /
 * pending / approvals 里，这里再发明一套续跑协议只会多一个会撒谎的状态源。
 *
 * 写失败不改变任务结果（与审计同一立场）：记 stderr，内存里的状态照旧可用。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HarnessConfig } from '../../config/index.js';
import { atomicWrite } from '../../util/atomic.js';
import type { JobView } from './jobs.js';

export const JOBS_DIRNAME = 'jobs';

export interface JobStore {
  save(view: JobView): void;
  load(): JobView[];
}

export function jobsDir(config: Pick<HarnessConfig, 'workspaceDir'>): string {
  return join(config.workspaceDir, JOBS_DIRNAME);
}

function safeName(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, '_');
}

function parseJob(text: string): JobView | null {
  let o: unknown;
  try {
    o = JSON.parse(text);
  } catch {
    return null;
  }
  if (o === null || typeof o !== 'object' || Array.isArray(o)) return null;
  const v = o as Partial<JobView>;
  if (
    typeof v.id !== 'string' ||
    v.id === '' ||
    typeof v.kind !== 'string' ||
    typeof v.status !== 'string' ||
    typeof v.createdAt !== 'string' ||
    typeof v.requestedBy !== 'string' ||
    v.params === null ||
    typeof v.params !== 'object' ||
    Array.isArray(v.params) ||
    v.progress === null ||
    typeof v.progress !== 'object' ||
    typeof v.progress.stage !== 'string' ||
    typeof v.progress.message !== 'string'
  ) {
    return null;
  }
  return v as JobView;
}

export function createJobStore(config: Pick<HarnessConfig, 'workspaceDir'>): JobStore {
  const dir = jobsDir(config);
  return {
    save(view) {
      try {
        mkdirSync(dir, { recursive: true });
        atomicWrite(join(dir, `${safeName(view.id)}.json`), `${JSON.stringify(view, null, 2)}\n`);
      } catch (e) {
        console.error(
          JSON.stringify({
            level: 'warn',
            at: 'harness.jobs',
            id: view.id,
            error: e instanceof Error ? e.message : String(e),
          }),
        );
      }
    },
    load() {
      if (!existsSync(dir)) return [];
      const out: JobView[] = [];
      let names: string[];
      try {
        names = readdirSync(dir).sort();
      } catch {
        return [];
      }
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        try {
          const view = parseJob(readFileSync(join(dir, name), 'utf8'));
          if (view !== null) out.push(view);
        } catch {
          // 单份读不动（半截文件 / 权限）不影响其它任务记录
        }
      }
      return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    },
  };
}
