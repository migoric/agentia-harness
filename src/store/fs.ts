import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { HarnessConfig } from '../config/index.js';
import { readCycles } from '../rsi/record/cycles.js';
import { readJournal } from '../rsi/record/journal.js';
import { spendWindowPath } from '../rsi/record/spend-ledger.js';
import { casesFromReport, summaryFromReport, verifiedFromRawCycle } from './normalize.js';
import { listReports, loadReport, type ReportSummary } from './read/reports.js';
import { listCycles, loadCycle } from './read/rsi.js';
import {
  type CycleDetail,
  type CycleSummary,
  clampLimit,
  clampOffset,
  type JournalEntryView,
  type JournalPage,
  type JournalQuery,
  type ReadStore,
  type RunDetail,
  type RunPage,
  type RunQuery,
  type RunSummary,
  type SpendWindow,
  type StoreStats,
  type TrendPoint,
} from './types.js';

/**
 * 文件后端（`ReadStore` 的盘实现）。
 *
 * 它存在的理由不是"兼容旧部署"，而是**单机开发必须不装数据库**。`harness serve`
 * 在本地跑一次就得先起一个 PG，这个工具的入门成本会立刻变成"先学会部署"；而
 * 文件读路径本来就是对的（`docs/storage.md` 第二节实测：5000 条 13ms）。
 *
 * 三条与库实现的**故意差异**，都在返回值里说清楚，不假装一致：
 *
 * 1. `invalid` 会有内容 —— 文件可能坏，库里的行是写入时校验过的；
 * 2. 分页在内存里做（文件后端本来就要全读，再切一段的成本可以忽略）；
 * 3. `bytes` 是工作区占用（递归 stat），不是表大小。
 */
export class FileStore implements ReadStore {
  readonly backend = 'file' as const;
  constructor(private readonly config: HarnessConfig) {}

  async runs(q: RunQuery): Promise<RunPage> {
    const all = listReports(this.config);
    const filtered = all.reports.filter((r) => matchesRun(r, q));
    const offset = clampOffset(q.offset);
    const limit = clampLimit(q.limit);
    return {
      total: filtered.length,
      items: filtered.slice(offset, offset + limit).map((r) => toRunSummary(r)),
      invalid: all.invalid,
    };
  }

  async run(name: string): Promise<RunDetail | null> {
    const one = loadReport(this.config, name);
    if (!one.ok) return null;
    return {
      ...summaryFromReport(name, one.report.raw, one.report.mtime),
      cases: casesFromReport(one.report.raw),
      raw: one.report.raw,
      rawPath: join(this.config.workspaceDir, 'reports', name),
    };
  }

  async trend(limit: number): Promise<readonly TrendPoint[]> {
    const all = listReports(this.config).reports.slice(0, clampLimit(limit, 30));
    return (
      all
        .map((r) => ({
          name: r.name,
          finishedAt: r.finishedAt ?? r.mtime,
          passRate: r.passRate,
          passed: r.passed,
          total: r.total,
          tokens: r.tokens,
          costUsd: r.costKnown ? r.costUsd : null,
        }))
        // 文件列表是新的在前；图上要左旧右新
        .reverse()
    );
  }

  async cycles(limit: number): Promise<readonly CycleSummary[]> {
    // 一次读完再切片：`listCycles` 内部就是全读（并做坏记录校验），
    // 逐个 `loadCycle` 会变成 O(n²) —— 800 轮时那是 32 万次 JSON.parse
    const records = readCycles(this.config);
    const summaries: CycleSummary[] = records
      .map((r) => ({
        cycleId: r.cycleId,
        at: r.at ?? null,
        dryRun: r.dryRun,
        verified: r.verified.length,
        accepted: r.accepted.length,
        acceptedIds: r.accepted.map((a) => a.id),
        targets: targetsOf(r),
        ...(r.tokens !== undefined ? { tokens: r.tokens } : {}),
        ...(r.costUsd !== undefined ? { costUsd: r.costUsd } : {}),
        // 契约（`CycleSummary`）里只有「是不是简化轮」这一个布尔，记录里是完整状态对象
        ...(r.shrink !== undefined ? { shrink: r.shrink.required } : {}),
        source: 'file' as const,
      }))
      // 与 `listCycles` 同一个排序口径（整段比较，见那边的注释）
      .sort((a, b) => {
        const x = a.at ?? '';
        const y = b.at ?? '';
        if (x === y) return 0;
        return x < y ? 1 : -1;
      });
    return summaries.slice(0, clampLimit(limit, 50));
  }

  async cycle(id: string): Promise<CycleDetail | null> {
    const one = loadCycle(this.config, id);
    if (!one.ok) return null;
    const raw = one.cycle;
    const summary = this.cycleSummaryOf(raw, id);
    return {
      ...summary,
      verifiedDetail: verifiedFromRawCycle(raw, new Set(summary.acceptedIds)),
      raw,
      source: 'file',
    };
  }

  async journal(q: JournalQuery): Promise<JournalPage> {
    // 坏记录要炸（与 CLI 同一口径）：这里**不**包 try/catch —— 账本是审计证据，
    // 静默显示一张空表比报错危险得多
    const views = readJournal(this.config).map((e, i) => toJournalView(e, i));
    const matched = views.filter((e) => matchesJournal(e, q));
    const offset = clampOffset(q.offset);
    const limit = clampLimit(q.limit);
    // 与库后端同一个顺序：新的在前
    const desc = [...matched].reverse();
    return {
      total: matched.length,
      accepted: matched.filter((e) => e.status === 'accepted').length,
      rejected: matched.filter((e) => e.status === 'rejected').length,
      entries: desc.slice(offset, offset + limit),
    };
  }

  async spend(): Promise<SpendWindow | null> {
    const path = spendWindowPath(this.config);
    if (!existsSync(path)) return null;
    try {
      // 刻意**不**用 `readSpendWindow()`：它对坏文件会改名备份，那是写操作。
      // 只读面不许写工作区（判据 15），预算账坏了就在页面上显示"读不出来"。
      const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
      if (typeof raw.startedAt !== 'number') return null;
      return {
        startedAt: new Date(raw.startedAt).toISOString(),
        usd: typeof raw.usd === 'number' ? raw.usd : 0,
        tokens: typeof raw.tokens === 'number' ? raw.tokens : 0,
        runs: typeof raw.runs === 'number' ? raw.runs : 0,
      };
    } catch {
      return null;
    }
  }

  async stats(): Promise<StoreStats> {
    const reports = listReports(this.config);
    let cycles = 0;
    let journal = 0;
    let live = 0;
    try {
      cycles = readCycles(this.config).length;
    } catch {
      cycles = 0;
    }
    try {
      const entries = readJournal(this.config);
      journal = entries.length;
      // 与库里的 `harness_journal_live` 视图逐字对齐：采纳且没有同 kind + 同 id 的回滚
      live = entries.filter(
        (e) =>
          e.status === 'accepted' &&
          !entries.some(
            (r) => r.reverted === true && r.kind === e.kind && r.proposalId === e.proposalId,
          ),
      ).length;
    } catch {
      journal = 0;
    }
    return {
      backend: 'file',
      runs: reports.reports.length,
      cycles,
      journal,
      liveAccepted: live,
      schemaVersion: null,
      bytes: dirBytes(this.config.workspaceDir),
      spend: await this.spend(),
    };
  }

  /** 单个轮次的摘要：`/api/rsi/cycles` 的列表与详情页共用同一份口径 */
  private cycleSummaryOf(raw: Record<string, unknown>, id: string): CycleSummary {
    const verified = Array.isArray(raw.verified) ? raw.verified : [];
    const accepted = Array.isArray(raw.accepted) ? raw.accepted : [];
    const targets = new Set<string>();
    for (const v of verified) {
      const p = (v as { proposal?: { patch?: { target?: unknown } } }).proposal?.patch?.target;
      if (typeof p === 'string') targets.add(p);
    }
    return {
      cycleId: typeof raw.cycleId === 'string' ? raw.cycleId : id,
      at: typeof raw.at === 'string' ? raw.at : null,
      dryRun: raw.dryRun === true,
      verified: verified.length,
      accepted: accepted.length,
      acceptedIds: accepted
        .map((a) => String((a as { id?: unknown }).id ?? ''))
        .filter((x) => x !== ''),
      targets: [...targets].sort(),
      ...(typeof raw.tokens === 'number' ? { tokens: raw.tokens } : {}),
      ...(typeof raw.costUsd === 'number' ? { costUsd: raw.costUsd } : {}),
      ...(typeof raw.shrink === 'boolean' ? { shrink: raw.shrink } : {}),
      source: 'file',
    };
  }
}

function targetsOf(r: ReturnType<typeof readCycles>[number]): string[] {
  const out = new Set<string>();
  for (const v of r.verified) {
    const t = v.proposal.patch?.target;
    if (typeof t === 'string') out.add(t);
  }
  return [...out].sort();
}

function dirBytes(dir: string): number | null {
  if (!existsSync(dir)) return 0;
  let total = 0;
  const walk = (d: string, depth: number): void => {
    if (depth > 6) return;
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const n of names) {
      const full = join(d, n);
      try {
        const st = statSync(full);
        if (st.isDirectory()) walk(full, depth + 1);
        else total += st.size;
      } catch {
        // 读不动就跳过：占用统计不值得让整页 500
      }
    }
  };
  walk(dir, 0);
  return total;
}

function matchesRun(r: ReportSummary, q: RunQuery): boolean {
  if (q.onlyFailed === true && r.passed >= r.total) return false;
  if (q.since !== undefined && q.since !== '') {
    const at = r.finishedAt ?? r.mtime;
    if (at < q.since) return false;
  }
  if (q.q !== undefined && q.q.trim() !== '') {
    const needle = q.q.trim().toLowerCase();
    const hay =
      `${r.name} ${r.agent ?? ''} ${r.model ?? ''} ${r.assetFingerprint ?? ''}`.toLowerCase();
    if (!hay.includes(needle)) return false;
  }
  return true;
}

function matchesJournal(e: JournalEntryView, q: JournalQuery): boolean {
  if (q.kind !== undefined && e.kind !== q.kind) return false;
  if (q.status !== undefined && e.status !== q.status) return false;
  if (q.q !== undefined && q.q.trim() !== '') {
    const needle = q.q.trim().toLowerCase();
    const hay = `${e.proposalId} ${e.target} ${e.reason}`.toLowerCase();
    if (!hay.includes(needle)) return false;
  }
  return true;
}

function toRunSummary(r: ReportSummary): RunSummary {
  return {
    name: r.name,
    finishedAt: r.finishedAt ?? r.mtime,
    total: r.total,
    passed: r.passed,
    passRate: r.passRate,
    tokens: r.tokens,
    costUsd: r.costKnown ? r.costUsd : null,
    costKnown: r.costKnown,
    ...(r.routeAccuracy !== undefined ? { routeAccuracy: r.routeAccuracy } : {}),
    ...(r.routeCases !== undefined ? { routeCases: r.routeCases } : {}),
    ...(r.agent !== undefined ? { agent: r.agent } : {}),
    ...(r.model !== undefined ? { model: r.model } : {}),
    schemaVersion: r.schemaVersion,
    ...(r.assetFingerprint !== undefined ? { assetsFingerprint: r.assetFingerprint } : {}),
    source: 'file',
  };
}

function toJournalView(e: ReturnType<typeof readJournal>[number], seq: number): JournalEntryView {
  const prediction = e.manifest?.prediction;
  return {
    seq,
    at: e.at,
    proposalId: e.proposalId,
    kind: e.kind ?? 'asset',
    status: e.status,
    target: e.target,
    reason: e.reason,
    ...(typeof prediction === 'string' ? { prediction } : {}),
    ablated: e.ablated === true,
    reverted: e.reverted === true,
    assetsBefore: e.assetsBefore,
    assetsAfter: e.assetsAfter,
    before: e.before,
    after: e.after,
    payload: e,
    source: 'file',
  };
}
