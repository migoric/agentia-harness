/**
 * 待批提案（`rsi --require-approval`）的 web 审批面：列 / 批准 / 拒绝。
 *
 * 与 CLI `rsi accept --pending <id>` 共用同一套落盘函数（`acceptManually`）和同一条
 * 锁（`withRsiLock`），不另写一条写资产的路径；只在它外面加了两件 web 需要的事：
 * - **列表视图**：相对路径 + 当前文件指纹是否已漂移（漂移时批准按钮应当被禁用/拒绝）；
 * - **审计**：谁批的、谁拒的由调度层记录。
 *
 * 拒绝不写 RSI journal：待批是「过了门但没落盘」，拒绝只是撤掉这份候选；写进账本会
 * 让教训抽取读到一个从未被采纳/被门否决的中间物。审计日志里有完整记录。
 */
import { existsSync, readFileSync } from 'node:fs';
import { relative, sep } from 'node:path';
import { discoverAssets } from '../../assets/discover.js';
import type { HarnessConfig } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import { acceptManually } from '../../rsi/accept/accept.js';
import {
  fileHash,
  listApprovals,
  type PendingApproval,
  readApproval,
  removeApproval,
} from '../../rsi/accept/approval.js';
import { recoverAccept } from '../../rsi/accept/commit.js';
import { withRsiLock } from '../../rsi/record/lock-guard.js';
import { readWorkerLock } from '../../rsi/record/worker-lock.js';

export interface ApprovalView {
  readonly id: string;
  readonly at: string;
  readonly target: string;
  readonly level: number;
  readonly reason: string;
  readonly file: string;
  readonly beforeHash: string;
  readonly currentHash: string | null;
  readonly stale: boolean;
  readonly proposal: PendingApproval['proposal'];
}

export interface ApprovalsList {
  readonly records: readonly ApprovalView[];
  readonly corrupt: number;
  readonly workerRunning: boolean;
}

function rel(config: HarnessConfig, file: string): string {
  return relative(config.root, file).split(sep).join('/');
}

function currentHash(file: string): string | null {
  try {
    return existsSync(file) ? fileHash(readFileSync(file, 'utf8')) : null;
  } catch {
    return null;
  }
}

export function listPending(config: HarnessConfig): ApprovalsList {
  const read = listApprovals(config);
  return {
    records: read.records.map((r) => {
      const cur = currentHash(r.file);
      return {
        id: r.id,
        at: r.at,
        target: r.target,
        level: r.level,
        reason: r.reason,
        file: rel(config, r.file),
        beforeHash: r.beforeHash,
        currentHash: cur,
        stale: cur !== r.beforeHash,
        proposal: r.proposal,
      };
    }),
    corrupt: read.corrupt,
    workerRunning: readWorkerLock(config)?.alive ?? false,
  };
}

export function acceptPendingOnWeb(
  config: HarnessConfig,
  id: string,
  note: string | undefined,
): { accepted: string; target: string; level: number; reason: string } {
  return withRsiLock(config, 'web approve', () => {
    // 与 CLI 同一条自愈：上次崩溃留下的半截采纳先补到与磁盘一致
    recoverAccept(config);
    let rec: PendingApproval;
    try {
      rec = readApproval(config, id);
    } catch (e) {
      if (e instanceof HarnessError && e.code === 'rsi.bad_record') throw e;
      throw new HarnessError('control.not_found', e instanceof Error ? e.message : String(e));
    }
    const text = readFileSync(rec.file, 'utf8');
    if (fileHash(text) !== rec.beforeHash) {
      throw new HarnessError(
        'control.conflict',
        `资产在批准之后被改过（批准时 ${rec.beforeHash}，现在 ${fileHash(text)}）—— ` +
          '不按旧候选覆盖；先看最新正文，必要时重新跑一轮 RSI',
      );
    }
    const assets = discoverAssets({
      skills: config.skillsDir,
      agents: config.agentsDir,
      tools: config.toolsDir,
    });
    const why =
      note === undefined || note.trim() === ''
        ? `人工批准（web；L${rec.level}；当初：${rec.reason}）`
        : `人工批准（web；L${rec.level}；当初：${rec.reason}；备注：${note.trim().slice(0, 200)}）`;
    const { entry } = acceptManually(config, assets, rec.proposal, why);
    removeApproval(config, id);
    return {
      accepted: entry.proposalId,
      target: entry.target,
      level: rec.level,
      reason: rec.reason,
    };
  });
}

export function rejectPendingOnWeb(
  config: HarnessConfig,
  id: string,
): { rejected: string; target: string } {
  return withRsiLock(config, 'web reject', () => {
    const read = listApprovals(config);
    const hit = read.records.find((r) => r.id === id);
    if (hit === undefined) {
      throw new HarnessError('control.not_found', `没有待批记录 ${id}`);
    }
    removeApproval(config, id);
    return { rejected: id, target: hit.target };
  });
}
