/**
 * 「验证通过、等人批」的提案 —— `.workspace/rsi/approvals/<id>.json`。
 *
 * 为什么需要第三条状态：`--knobs` 一开，结构旋钮（工具表、模型）会让 RSI 自己改
 * **能力边界**。实验室里这是效率，生产里这是「未经审批的变更」——而 `--dry-run`
 * 只能全有全无：要么什么都不落盘，要么连正文改动也一起要人盯着。
 *
 * 所以这里只做一件事：把**已经过门**的提案连同它落盘需要的全部前提存下来，
 * 等人敲一条命令再应用。存的前提有两个，缺一不可：
 *
 * - `file`：要改的资产绝对路径（`--pending` 不要再重新推导目标，推导错了就是改错文件）；
 * - `beforeHash`：批准那一刻该文件的指纹。应用前比对 —— 人可能批准的是「昨天的正文」，
 *   而中间另一轮已经改过它。指纹不符就拒绝，而不是把旧候选硬套上去。
 *
 * 与 `record/pending.ts` 的分工：那个是**崩溃安全带**（远端候选已写盘、验证未完成，
 * 必须能还原），是单槽位、有备份、有恢复协议；这个是**审批队列**（候选没写盘，
 * 等人决定要不要写）。两者都叫 pending 是历史，语义完全不同 —— 不要合并。
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { WorkspacePaths } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import type { KnobLevel } from '../propose/knobs.js';
import { levelOf } from '../propose/knobs.js';
import { atomicWrite } from '../record/journal.js';
import type { AssetPatch, Proposal } from '../types.js';

export const APPROVAL_SCHEMA = 1;

export interface PendingApproval {
  readonly schema: number;
  /** 就是提案 id（`p-<时间戳>-<序号>`）：`rsi accept --pending <id>` 用它 */
  readonly id: string;
  readonly at: string;
  readonly target: string;
  /** 触发审批的旋钮级别（`--require-approval` 的阈值 ≤ 它才落 pending） */
  readonly level: KnobLevel;
  /** 当时门给出的理由 —— 批准时该看的就是这句，不必回翻轮次记录 */
  readonly reason: string;
  readonly file: string;
  readonly beforeHash: string;
  readonly proposal: Proposal;
}

export function approvalsDir(p: WorkspacePaths): string {
  return join(p.workspaceDir, 'rsi', 'approvals');
}

/**
 * 一次采纳需要的旋钮级别。
 *
 * 取补丁里**最高**的那一级：一个补丁同时改 `description`（L1）与 `model`（L3）时，
 * 风险是 L3 的，按 L1 放行等于用最小的那个数承担最大的后果。
 * 消融（退役一份技能）按 L2 计：它不动工具表签名，但会改变「这个能力还在不在」。
 */
export function acceptLevelOf(patch: AssetPatch): KnobLevel {
  if (patch.ablate === true) return 2;
  let level: KnobLevel = 0;
  for (const key of Object.keys(patch.settings ?? {})) {
    const l = levelOf(key);
    if (l !== undefined && l > level) level = l;
  }
  return level;
}

export function fileHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

export function writeApproval(
  p: WorkspacePaths,
  input: {
    proposal: Proposal;
    level: KnobLevel;
    reason: string;
    file: string;
    fileText: string;
  },
): PendingApproval {
  const dir = approvalsDir(p);
  mkdirSync(dir, { recursive: true });
  const rec: PendingApproval = {
    schema: APPROVAL_SCHEMA,
    id: input.proposal.id,
    at: new Date().toISOString(),
    target: input.proposal.patch.target,
    level: input.level,
    reason: input.reason,
    file: input.file,
    beforeHash: fileHash(input.fileText),
    proposal: input.proposal,
  };
  atomicWrite(join(dir, `${safeId(rec.id)}.json`), `${JSON.stringify(rec, null, 2)}\n`);
  return rec;
}

export interface ApprovalsRead {
  readonly records: readonly PendingApproval[];
  /** 读不出来的条目（半截 JSON / 缺字段）—— 交给 doctor 报，不在这里抛 */
  readonly corrupt: number;
}

export function listApprovals(p: WorkspacePaths): ApprovalsRead {
  const dir = approvalsDir(p);
  if (!existsSync(dir)) return { records: [], corrupt: 0 };
  const records: PendingApproval[] = [];
  let corrupt = 0;
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.json')) continue;
    const rec = parseApproval(readFileSync(join(dir, name), 'utf8'));
    if (rec === undefined) corrupt += 1;
    else records.push(rec);
  }
  return { records, corrupt };
}

/** 读一条；不存在就是用法错误（`--pending` 打错了），不猜也不回落到最近一条 */
export function readApproval(p: WorkspacePaths, id: string): PendingApproval {
  const file = join(approvalsDir(p), `${safeId(id)}.json`);
  if (!existsSync(file)) {
    const all = listApprovals(p).records.map((r) => r.id);
    throw new HarnessError(
      'config.invalid',
      `没有待批记录 ${id}${all.length === 0 ? '（当前没有待批提案）' : `。现有：${all.join(', ')}`}`,
    );
  }
  const rec = parseApproval(readFileSync(file, 'utf8'));
  if (rec === undefined) {
    throw new HarnessError(
      'rsi.bad_record',
      `${file} 读不出来（半截 JSON 或缺字段）。它记录着要改哪个文件、改前指纹 —— ` +
        '确认内容后删掉它，别让一条坏记录卡住审批',
    );
  }
  return rec;
}

export function removeApproval(p: WorkspacePaths, id: string): void {
  rmSync(join(approvalsDir(p), `${safeId(id)}.json`), { force: true });
}

/** 文件名只许安全字符：提案 id 来自模型输出，不能直接拼路径 */
function safeId(id: string): string {
  return id.replace(/[^\w.-]/g, '_');
}

function parseApproval(text: string): PendingApproval | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null) return undefined;
  const o = raw as Partial<PendingApproval>;
  if (o.schema !== APPROVAL_SCHEMA) return undefined;
  if (typeof o.id !== 'string' || typeof o.target !== 'string') return undefined;
  if (typeof o.file !== 'string' || typeof o.beforeHash !== 'string') return undefined;
  if (typeof o.proposal !== 'object' || o.proposal === null) return undefined;
  return {
    schema: APPROVAL_SCHEMA,
    id: o.id,
    at: typeof o.at === 'string' ? o.at : '',
    target: o.target,
    level: (typeof o.level === 'number' ? o.level : 0) as KnobLevel,
    reason: typeof o.reason === 'string' ? o.reason : '',
    file: o.file,
    beforeHash: o.beforeHash,
    proposal: o.proposal as Proposal,
  };
}
