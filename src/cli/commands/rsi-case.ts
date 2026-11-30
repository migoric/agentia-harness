import { HarnessError } from '../../errors.js';
import {
  type CaseDraftOutcome,
  draftCases,
  listDrafts,
  promoteDraft,
} from '../../rsi/case-draft.js';
import { boolFlag, numFlag, strFlag } from '../args.js';
import { assetsOf, type CliContext } from '../context.js';
import { json, say, warn } from '../output.js';
import { requireModel } from '../require-model.js';
import { tuningOf } from './run.js';

/**
 * `harness rsi case draft|list|promote` —— 自动产生判据。
 *
 * 三个动作刻意分开，因为它们的**风险与频率**完全不同：
 * - `draft` 花钱、产出草稿（人要先看红/绿两行）；
 * - `list` 只读；
 * - `promote` 改的是判定集本身 —— 一旦进留出集，它就开始参与「能不能采纳」的判决。
 *
 * promote 不做成 draft 的自动尾部：那条自动尾巴会让「模型写的断言」直接变成判据，
 * 而判据是闭环里唯一不允许自产自用的东西。
 */
export async function rsiCaseCommand(
  ctx: CliContext,
  action: string | undefined,
  name?: string,
): Promise<number> {
  if (action === undefined) {
    throw new HarnessError(
      'config.invalid',
      '用法：harness rsi case <draft|list|promote>\n' +
        '  draft --case <名字>[,<名字>]   从最近一次采纳起草断言（红绿双跑，不通过不留下）\n' +
        '  list                            看草稿与它们的红绿结论\n' +
        '  promote <名字>                  把 verified 的草稿提升进 evals/（留出集+批次）',
    );
  }
  if (action === 'list') return listCommand(ctx);
  if (action === 'promote') {
    if (name === undefined) {
      throw new HarnessError(
        'config.invalid',
        'promote 需要一个草稿名：harness rsi case promote <名字>',
      );
    }
    const r = promoteDraft(ctx.config, name);
    if (boolFlag(ctx.flags, 'json')) {
      json(r);
    } else {
      say(`已提升：${r.to}（留出集第 ${r.phase} 批）`);
      say('它现在参与判决了 —— 记得把这次提升与资产改动一起提交。');
    }
    return 0;
  }
  if (action === 'draft') return draftCommand(ctx);
  throw new HarnessError(
    'config.invalid',
    `rsi case 没有子命令 "${action}"（可用: draft, list, promote）`,
  );
}

async function draftCommand(ctx: CliContext): Promise<number> {
  const raw = strFlag(ctx.flags, 'case');
  if (raw === undefined || raw.trim() === '') {
    throw new HarnessError(
      'config.invalid',
      '--case 必填：给一条（或逗号分隔的几条）**这次修复所针对的**用例名。' +
        'journal 里没有记录「改了哪条用例」，靠猜会对着无关用例起草',
    );
  }
  const cases = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  const maxAssertions = numFlag(ctx.flags, 'max-assertions');
  // draft 会调模型（起草）并跑两次评测。`needsModel` 只按子命令判，这里显式开闸：
  // 漏了它，缺 key 时会在第一次模型调用处抛一个 401，而不是「你先配 key」
  requireModel({ ...ctx, needsModel: true });
  const assets = assetsOf(ctx);
  const report = await draftCases({
    config: ctx.config,
    assets,
    cases,
    ...(strFlag(ctx.flags, 'from') !== undefined ? { from: strFlag(ctx.flags, 'from') } : {}),
    ...(maxAssertions !== undefined ? { maxAssertions } : {}),
    ...tuningOf(ctx, assets),
  });
  if (boolFlag(ctx.flags, 'json')) {
    json(report);
    return 0;
  }
  say(`来源 ${report.from} → ${report.target}`);
  for (const o of report.outcomes) renderOutcome(o);
  if (!report.cost.known) warn('成本读数不完整（有调用没定价或端点没报计量）');
  const verified = report.outcomes.filter((o) => o.status === 'verified').length;
  say(
    `\n${report.outcomes.length} 条：${verified} 条通过红绿双跑` +
      (verified > 0 ? '（看一遍再 `rsi case promote`）' : ''),
  );
  // 起草失败不是「命令失败」：它是一次正常的判定结果（模型写不出有判别力的断言）
  return 0;
}

function listCommand(ctx: CliContext): number {
  const drafts = listDrafts(ctx.config);
  if (boolFlag(ctx.flags, 'json')) {
    json(drafts);
    return 0;
  }
  if (drafts.length === 0) {
    say('没有草稿（`rsi case draft --case <名字>` 会生成）');
    return 0;
  }
  for (const d of drafts) {
    const mark = d.status === 'verified' ? '✓' : '✗';
    say(`${mark} ${d.case}  ${d.status}  —— ${d.note}`);
    for (const a of d.assertions) say(`    ${a}`);
  }
  return 0;
}

function renderOutcome(o: CaseDraftOutcome): void {
  const mark = o.status === 'verified' ? '✓' : o.status === 'skipped' ? '–' : '✗';
  const runs =
    o.red === undefined
      ? ''
      : ` 红 ${o.red.passed}/${o.red.samples} 绿 ${o.green?.passed ?? 0}/${o.green?.samples ?? 0}`;
  say(`  ${mark} ${o.case}  ${o.status}${runs}`);
  say(`    ${o.note}`);
  for (const a of o.assertions) say(`    + ${a}`);
  if (o.rationale !== undefined && o.rationale !== '') say(`    理由：${o.rationale}`);
  if (o.path !== undefined) say(`    → ${o.path}`);
}
