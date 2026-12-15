/**
 * 操作审计 —— `.workspace/audit/actions.jsonl`（append-only，一行一条）。
 *
 * 为什么单独一份而不是复用 RSI journal：journal 记的是**资产变更**的语义（采纳/拒绝/
 * 回滚），它的一句话是给归因读的；审计要回答的是**谁在什么时候通过 web 做了什么**，
 * 包括标注、跑任务、取消、改用例这些不碰 RSI 账本的动作。混进去会让 journal 的每个
 * 读者都要学会忽略新 kind，而账本的教训抽取也会被一堆无关记录稀释。
 *
 * 写失败不改变业务结果：审计是旁证。但也不能静默 —— 打一行 stderr，至少日志里能查。
 * 反过来读失败不影响写；读侧遇到坏行跳过，只把能解析的行给出来。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { WorkspacePaths } from '../../config/index.js';
import type { Identity } from './auth.js';

export interface AuditEntry {
  readonly at: string;
  readonly user: string;
  readonly role: string;
  readonly via: string;
  readonly action: string;
  readonly target?: string | undefined;
  readonly ok: boolean;
  readonly detail?: unknown;
}

export function auditPath(p: WorkspacePaths): string {
  return join(p.workspaceDir, 'audit', 'actions.jsonl');
}

export function recordAudit(
  p: WorkspacePaths,
  who: Pick<Identity, 'name' | 'role' | 'via'>,
  input: {
    readonly action: string;
    readonly target?: string | undefined;
    readonly ok?: boolean | undefined;
    readonly detail?: unknown;
  },
): void {
  const file = auditPath(p);
  const entry: AuditEntry = {
    at: new Date().toISOString(),
    user: who.name,
    role: who.role,
    via: who.via,
    action: input.action,
    ok: input.ok ?? true,
    ...(input.target !== undefined ? { target: input.target } : {}),
    ...(input.detail !== undefined ? { detail: input.detail } : {}),
  };
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch (e) {
    console.error(
      JSON.stringify({
        level: 'warn',
        at: 'harness.audit',
        error: e instanceof Error ? e.message : String(e),
        action: input.action,
      }),
    );
  }
}

export function readAudit(
  p: WorkspacePaths,
  limit = 100,
): { total: number; entries: AuditEntry[]; badLines: number } {
  const file = auditPath(p);
  if (!existsSync(file)) return { total: 0, entries: [], badLines: 0 };
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return { total: 0, entries: [], badLines: 0 };
  }
  const all: AuditEntry[] = [];
  let badLines = 0;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const o = JSON.parse(line) as Partial<AuditEntry>;
      if (
        typeof o.at !== 'string' ||
        typeof o.user !== 'string' ||
        typeof o.action !== 'string' ||
        typeof o.ok !== 'boolean'
      ) {
        badLines += 1;
        continue;
      }
      all.push({
        at: o.at,
        user: o.user,
        role: typeof o.role === 'string' ? o.role : '',
        via: typeof o.via === 'string' ? o.via : '',
        action: o.action,
        ok: o.ok,
        ...(typeof o.target === 'string' ? { target: o.target } : {}),
        ...(o.detail !== undefined ? { detail: o.detail } : {}),
      });
    } catch {
      badLines += 1;
    }
  }
  const n = Math.max(0, Math.min(Math.trunc(limit), 1000));
  return { total: all.length, entries: n === 0 ? [] : all.slice(-n), badLines };
}
