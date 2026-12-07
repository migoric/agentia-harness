import { evidenceTable } from '../../../rsi/record/evidence-table.js';
import { usd } from '../../../util/usd.js';
import { boolFlag } from '../../args.js';
import type { CliContext } from '../../context.js';
import { json, say } from '../../render/output.js';

/**
 * `harness rsi evidence` —— 历次改动的成本与产出，排成一张表。
 *
 * 与 `harness evidence`（把一次评测的报告落成三层证据语料）**不是一回事**，两者
 * 名字撞了但方向相反：那个是「往里存」，这个是「往外看」。帮助文本里点明，
 * 否则下一个找证据语料的人会在这里困惑。
 *
 * 只读，且不需要模型凭据 —— 它读的是已经写下来的轮次记录。
 */
export function rsiEvidenceCommand(ctx: CliContext): number {
  const report = evidenceTable(ctx.config);
  if (boolFlag(ctx.flags, 'json')) {
    json(report);
    return 0;
  }
  if (report.rows.length === 0) {
    say('还没有轮次记录 —— 先跑一轮：harness rsi');
    return 0;
  }
  say('轮次              失败  验  采  翻转  留出    token     美元');
  for (const r of report.rows) {
    const at = r.cycleId.replace('T', ' ').slice(0, 16);
    say(
      `${at}  ${pad(r.failuresBefore, 4)} ${pad(r.verified, 3)} ${pad(r.accepted, 3)} ` +
        `${pad(r.fixed, 4)}  ${r.holdout.padEnd(6)} ${pad(r.tokens, 8)} ${padUsd(r.usd, r.costKnown)}` +
        `${r.dryRun ? '  dry-run' : ''}`,
    );
  }
  const t = report.totals;
  say('');
  say(
    `${t.cycles} 轮 · 采纳 ${t.accepted} 条 · 翻转 ${t.fixed} 条用例` +
      (t.attributionGained > 0 ? ` · 可归因率涨 ${t.attributionGained} 条` : ''),
  );
  say(`${costLine(t.usd, t.usdKnownCycles, report.lowerBoundCycles)} · token ${t.tokens}`);
  say(
    t.usdPerFixed === undefined
      ? '每美元翻转数给不出：要么没有翻转，要么没有一份完整读数 —— 两者结论不同，别混着说'
      : `每翻转一条用例约 ${usd(t.usdPerFixed)}（只按读数完整的那 ${t.usdKnownCycles} 轮算）`,
  );
  say(`注：${report.note}`);
  return 0;
}

function pad(v: number | undefined, width: number): string {
  return (v === undefined ? '-' : String(v)).padStart(width);
}

/**
 * 成本那一句 —— 三种情形分开写，因为「花了多少」在这三种下的可读法不同：
 * 全部完整（可以当总量用）、全部下界（只能当下界）、两者混着（总量是下界，比值的
 * 样本只有完整的那几轮）。一句话糊过去，读者会把它当成一个确切的总量。
 */
function costLine(total: number, exact: number, lower: number): string {
  if (exact === 0 && lower === 0) return '成本 未知（这些轮次都没有美元读数）';
  if (exact === 0) return `成本 ~${usd(total)}（${lower} 轮都只有下界：至少有一条用例没定价）`;
  if (lower === 0) return `成本 ${usd(total)}（${exact} 轮，读数完整）`;
  return `成本 ~${usd(total)}（${exact} 轮完整、${lower} 轮只是下界）`;
}

/** 美元读数缺席写「-」（没读数），下界写「~」—— 与「免费」是三件事 */
function padUsd(v: number | undefined, known: boolean): string {
  if (v === undefined) return '-'.padStart(8);
  return `${known ? '' : '~'}${usd(v)}`.padStart(8);
}
