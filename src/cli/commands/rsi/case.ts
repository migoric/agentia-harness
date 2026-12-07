import { HarnessError } from '../../../errors.js';
import { auditCases } from '../../../rsi/case/audit.js';
import {
  type CaseDraftOutcome,
  type DraftBlame,
  draftCases,
  listDrafts,
  promoteDraft,
} from '../../../rsi/case/draft.js';
import { findFailureMode } from '../../../rsi/record/cycles.js';
import type { FailureKind } from '../../../rsi/types.js';
import { boolFlag, numFlag, strFlag } from '../../args.js';
import { assetsOf, type CliContext } from '../../context.js';
import { json, say, warn } from '../../render/output.js';
import { requireModel } from '../../require-model.js';
import { tuningOf } from '../run.js';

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
      '用法：harness rsi case <draft|list|promote|audit>\n' +
        '  draft --case <名字>[,<名字>]   从最近一次采纳起草断言（红绿双跑，不通过不留下）\n' +
        '  draft --mode <模式id>          对某个失败模式下的**所有**失败用例一次起草\n' +
        '  list                            看草稿与它们的红绿结论\n' +
        '  audit                           看现有用例靠什么判对错（硬判据 / 文本匹配 / 只判没崩）\n' +
        '  promote <名字>                  把 verified 的草稿提升进 evals/（留出集+批次）',
    );
  }
  if (action === 'audit') return auditCommand(ctx);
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
  const modeId = strFlag(ctx.flags, 'mode');
  if (raw !== undefined && modeId !== undefined) {
    throw new HarnessError(
      'config.invalid',
      '--case 与 --mode 不能一起用：一个是点名用例，一个是「那个失败模式下的全部用例」',
    );
  }
  const picked = modeId !== undefined ? casesOfMode(ctx, modeId) : casesOfFlag(raw);
  const cases = picked.cases;
  const maxAssertions = numFlag(ctx.flags, 'max-assertions');
  // draft 会调模型（起草）并跑两次评测。`needsModel` 只按子命令判，这里显式开闸：
  // 漏了它，缺 key 时会在第一次模型调用处抛一个 401，而不是「你先配 key」
  requireModel({ ...ctx, needsModel: true });
  const assets = assetsOf(ctx);
  const agent = strFlag(ctx.flags, 'agent');
  const report = await draftCases({
    config: ctx.config,
    assets,
    cases,
    ...(agent !== undefined ? { agent } : {}),
    ...(strFlag(ctx.flags, 'from') !== undefined ? { from: strFlag(ctx.flags, 'from') } : {}),
    ...(maxAssertions !== undefined ? { maxAssertions } : {}),
    ...(modeId !== undefined ? { modeId } : {}),
    ...(picked.kind !== undefined ? { kind: picked.kind } : {}),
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
  // 退出码按「至少一条 verified」给：批量起草时，全部被拒说明这一次什么都没长出来，
  // CI 与脚本要能不看输出就分开这两种结局。单条起草同样适用（一条 verified 就是 0）
  return verified > 0 ? 0 : 1;
}

/**
 * `--case a,b,c` → 用例名列表。
 *
 * journal 里没有记录「改了哪条用例」，所以必须点名，不许猜 —— 猜错会对着无关用例
 * 起草，而红绿双跑会把它拒掉，白花两遍评测钱。
 */
function casesOfFlag(raw: string | undefined): {
  readonly cases: readonly string[];
  readonly kind?: FailureKind | undefined;
} {
  if (raw === undefined || raw.trim() === '') {
    throw new HarnessError(
      'config.invalid',
      '要么 --case 给一条（或逗号分隔的几条）**这次修复所针对的**用例名，' +
        '要么 --mode 给一个失败模式 id（对那个模式下的全部失败用例一次起草）。' +
        'journal 里没有记录「改了哪条用例」，靠猜会对着无关用例起草',
    );
  }
  return {
    cases: raw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== ''),
  };
}

/**
 * `--mode <id>` → 那个模式下**所有**失败用例（C1）。
 *
 * 一次一条是人工的一条一条发起：判据起草这一步仍然没自动化完，而它恰恰是「自动产生
 * 判据」的定义。批量不是「更快」，是「这件事机器自己做完了」。
 *
 * 数据源是轮次记录里的 `modes`（`cycles.ts` 的唯一读入口），不新开账本：模式 id 的
 * 签名归一化过，所以同一个坏法跨轮次是同一个 id。取**最近一轮** —— 上一轮已修好的
 * 模式再起草时，红跑只会说「修复前就通过」。
 */
function casesOfMode(
  ctx: CliContext,
  modeId: string,
): { readonly cases: readonly string[]; readonly kind: FailureKind } {
  const hit = findFailureMode(ctx.config, modeId);
  if (hit === undefined) {
    throw new HarnessError(
      'rsi.no_signal',
      `没有失败模式 "${modeId}" —— 用最近一次轮次回执里的 id（形如 omission:1a2b3c），` +
        '或者先跑一轮 `harness rsi`让失败模式被采集出来',
    );
  }
  if (hit.mode.cases.length === 0) {
    throw new HarnessError('rsi.no_signal', `模式 ${modeId} 没有失败用例，无从起草`);
  }
  say(
    `模式 ${modeId}（${hit.mode.kind}，${hit.mode.cases.length} 条失败用例，` +
      `来自轮次 ${hit.cycleId}）：${hit.mode.cases.join(', ')}`,
  );
  return { cases: hit.mode.cases, kind: hit.mode.kind };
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
    // 归因标签：`flaky` 与 `assertion` 在被拒时长得一样（都是 ✗），但下一步动作不同 ——
    // 前者重跑，后者改断言。不在这里分开，人只会一律去改断言
    const blame = d.blame === undefined ? '' : `[${BLAME_LABEL[d.blame]}] `;
    // 断言类型分布：这一批是不是只会写 contains，在这里一眼可见（C4）
    const kinds =
      d.assertionKinds === undefined
        ? ''
        : `（${Object.entries(d.assertionKinds)
            .map(([k, n]) => `${k} ${n}`)
            .join(' / ')}）`;
    say(`${mark} ${d.case}  ${d.status}  ${blame}${kinds}—— ${d.note}`);
    for (const a of d.assertions) say(`    ${a}`);
  }
  return 0;
}

/** 归因标签是展示层的事：sidecar 存机器可读值，终端说人话 */
const BLAME_LABEL: Readonly<Record<DraftBlame, string>> = {
  powerless: '无判别力',
  flaky: '修复不稳',
  assertion: '断言没过',
  regression: '修复回归',
  mixed: '两类都有',
};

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

/**
 * `rsi case audit` —— 现有用例靠什么判对错。
 *
 * 只读、零成本，且**不判用例的对错**：它回答的是「这份用例集有多少条能在改措辞时
 * 还抓得住错」。`-` 前缀标出软判据（文本匹配 / 只判没崩），因为那两类正是假绿的来源。
 */
function auditCommand(ctx: CliContext): number {
  const report = auditCases(ctx.config.evalsDir);
  if (boolFlag(ctx.flags, 'json')) {
    json(report);
    return report.hardRate > 0 ? 0 : 1;
  }
  if (report.total === 0) {
    say(report.verdict);
    return 1;
  }
  for (const c of report.cases) {
    const soft = c.strength === '软判据' || c.strength === '只判没崩';
    say(
      `${soft ? '-' : '+'} ${c.name.padEnd(24)} ${c.strength.padEnd(6)} [${c.split}]  ` +
        c.basis.join(' + '),
    );
    if (c.note !== undefined) say(`    ${c.note}`);
  }
  say('');
  say(
    ['环境观测', '可执行观测', '软判据', '只判没崩']
      .map((s) => `${s} ${report.counts[s as keyof typeof report.counts]}`)
      .join(' · '),
  );
  say(report.verdict);
  // 退出码：有硬判据就算过。全软判据的工程不该看起来「一切正常」——
  // 它的通过率撑不起 RSI 的采纳判据，而那件事只有在这里才会被明说
  return report.hardRate > 0 ? 0 : 1;
}
