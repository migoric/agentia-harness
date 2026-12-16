/**
 * 序贯看的账本 —— 让 `--watch` 跨进程累计「这是第几次看」。
 *
 * 此前 `--watch` 的 α 收紧用的是进程内的 `round`：被 kill 重启后从第 1 次重新计，
 * 一个反复崩溃重启的 worker 每轮都用最宽的门槛（α/2），族错误率随时间无界上涨。
 * 这份文件只做一件事：**在跑这一轮之前**把次数 +1 并原子落盘。
 *
 * 三条口径：
 *
 * 1. **先记账、后跑轮**。跑完再记的话，崩溃循环会无限复用同一个 look 而不付代价；
 *    先记的代价是「跑了但没跑成也消耗一次看」—— 偏保守的方向，可以接受。
 * 2. **计数不随 α 变**。账本只存看过多少次；门槛由 `alphaForSequentialLook(α, k)`
 *    现算。改 α 不该重置预算。
 * 3. **坏文件不静默归零**（与 `spend-ledger.ts` 同一条）：归零等于送一次最宽的
 *    门槛，所以坏文件改名留存、开新计数，并把这件事放进 `note` 说出来。
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { WorkspacePaths } from '../../config/index.js';
import { atomicWrite } from '../../util/atomic.js';

export interface SequentialLedger {
  readonly schema: 1;
  readonly looks: number;
  readonly updatedAt: number;
}

export interface SequentialRead {
  readonly ledger: SequentialLedger;
  readonly note?: string | undefined;
}

export function sequentialPath(p: WorkspacePaths): string {
  return join(p.workspaceDir, 'rsi', 'sequential.json');
}

function empty(now: number): SequentialLedger {
  return { schema: 1, looks: 0, updatedAt: now };
}

export function readSequential(p: WorkspacePaths, now: number = Date.now()): SequentialRead {
  const path = sequentialPath(p);
  if (!existsSync(path)) return { ledger: empty(now) };
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<SequentialLedger>;
    const looks = raw.looks;
    if (raw.schema !== 1 || typeof looks !== 'number' || !Number.isInteger(looks) || looks < 0) {
      throw new Error('缺少 schema/looks');
    }
    return {
      ledger: {
        schema: 1,
        looks,
        updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : now,
      },
    };
  } catch (err) {
    const keep = `${path}.corrupt-${now}`;
    try {
      atomicWrite(keep, readFileSync(path, 'utf8'));
    } catch {
      // 备份失败也继续：下面 note 会说明从 0 起算
    }
    return {
      ledger: empty(now),
      note:
        `序贯账本读不出来（${err instanceof Error ? err.message : String(err)}）—— ` +
        `已从第 1 次重新计数，旧文件留存为 ${keep}（这会暂时放宽门槛，建议排查）`,
    };
  }
}

/** 记一次「看」并返回这是第几次（1 起）；写失败会抛出，由调用方决定降级 */
export function reserveLook(
  p: WorkspacePaths,
  now: number = Date.now(),
): { look: number } & SequentialRead {
  const read = readSequential(p, now);
  const next: SequentialLedger = {
    schema: 1,
    looks: read.ledger.looks + 1,
    updatedAt: now,
  };
  const path = sequentialPath(p);
  mkdirSync(dirname(path), { recursive: true });
  atomicWrite(path, `${JSON.stringify(next, null, 2)}\n`);
  return {
    look: next.looks,
    ledger: next,
    ...(read.note !== undefined ? { note: read.note } : {}),
  };
}
