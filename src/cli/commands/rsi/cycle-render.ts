/**
 * 轮次回执的排版（`main.ts` 的 400 行守卫把它挤了出来）。
 *
 * 拆分的理由不是「文件太长不好看」，而是**这一半与那一半的读者不同**：
 * `main.ts` 决定「跑不跑、用什么参数、结果怎么变成退出码」，这里只负责「把一轮
 * 发生了什么说清楚」。前者改错会跑错东西，后者改错只会让人看不懂 —— 两种风险
 * 放在同一个文件里，审阅时就得同时盯两件事。
 *
 * 与 `mode-line.ts` 同一个先例：`main.ts` 原样 re-export，调用方不用改。
 */
import type { CycleReport, VerifyOutcome } from '../../../rsi/types.js';
import { usd } from '../../../util/usd.js';
import { say } from '../../render/output.js';
import { modeLine } from './mode-line.js';

/** 单轮的完整回执（多轮时每轮打一遍） */
export function renderCycle(report: CycleReport): void {
  say(`轮次 ${report.cycleId}（记录 ${report.path}）`);
  if (report.shrink?.required === true) {
    say(`简化轮：${report.shrink.reason ?? '配额已到期'}`);
  }
  // 工程故障与失败模式**分开打**：前者不进提案池，混在「失败模式 N 个」里会让人
  // 以为它们也会被修 —— 而下一步是去查端点，不是等下一轮
  const eng = report.engineering ?? [];
  if (eng.length > 0) {
    const samples = eng.reduce((sum, m) => sum + m.count, 0);
    say(
      `工程故障 ${eng.length} 个（${samples} 条用例没跑起来：端点报错 / 超时 / run 抛出）` +
        '—— 不由资产修复，不进提案：',
    );
    for (const m of eng) {
      say(`  [engineering] ${m.signature}  ×${m.count} → ${m.cases.join(', ')}`);
    }
    say('  先查端点、凭据与超时；改提示词修不好它');
  }
  if (report.modes.length === 0) {
    // 两者都空才是「真的没有失败」；只有工程故障时上一段已经说清了原因
    say(eng.length === 0 ? '没有失败样本，无需改进' : '没有可修的失败模式，本轮不提案');
    return;
  }
  say(`失败模式 ${report.modes.length} 个：`);
  // 账本回灌是软约束（写进提示词），看不见就等于没有 —— 把条数打出来。两半都要：
  // 「试过但没成立」与「成立过的改动」（A3），只记一条读数会让两者长得一样
  if ((report.historyConsulted ?? 0) > 0)
    say(`（提案前参考了 ${report.historyConsulted} 条历史教训：试过但没成立的方向）`);
  if ((report.successesConsulted ?? 0) > 0)
    say(`（提案前参考了 ${report.successesConsulted} 段成立过的改动：同一资产上验证过并已落盘）`);
  for (const m of report.modes) {
    // 目标来自**这一轮真的提了的那条提案**，不是按 kind 猜 —— 有病根时候选表会指技能
    const aim = report.proposals.find((p) => p.modeId === m.id)?.patch.target;
    say(modeLine(m, report.baseline?.agent, aim));
  }
  say(
    report.billed !== undefined
      ? // 有账单就以账单为主：它才是真的扣掉的钱，估算只是同一次花的另一种算法。
        // 「下界」两个字不能省 —— 余额只有两位小数，小额花费读出来是 0
        `\n本轮成本 ${usd(report.costUsd)}（账单下界 ${report.billed.amount.toFixed(2)} ${report.billed.currency}` +
          `${report.billed.perUsd === undefined ? '' : `，按 1 USD = ${report.billed.perUsd} 折算`}）`
      : report.costKnown
        ? `\n本轮成本 ${usd(report.costUsd)}`
        : `\n本轮成本未知（模型不在价格表内、端点也没报计量），token 只能当代理`,
  );
  const budget = budgetLine(report);
  if (budget !== undefined) say(budget);
  say(`\n提出 ${report.proposals.length} 个提案，验证 ${report.verified.length} 个：`);
  if (report.alternate !== undefined) {
    // 不说这一句，人只看到「提了 2 个」—— 会以为模型自己给了两个方案，
    // 于是下次调模型参数试图「让它多提几个」，而真正的机制是换目标重试
    say(
      `  首选目标被否，换目标再试一次：${report.alternate.avoided.join(', ')} → ${report.alternate.target}`,
    );
  }
  for (const v of report.verified) {
    say(
      `  ${v.gate.ok ? 'PASS ' : 'BLOCK'}  ${v.proposal.id} → ${v.proposal.patch.target}：${v.gate.reason}`,
    );
    const hint = diffHint(v);
    if (hint !== undefined) say(`        ${hint}`);
  }
  if (report.holdoutBatch !== undefined) {
    const b = report.holdoutBatch;
    // 复用（只在未分期工程里可能）必须明说：它不会报错，但那一次验证的假阳性已经
    // 不再是 5%，而通过率看起来与第一次一模一样
    const reuse =
      b.priorUses > 0
        ? `（⚠️ 复用第 ${b.priorUses + 1} 次${b.enforced ? '' : '：工程未分期留出集'}）`
        : '';
    say(`\n留出集第 ${b.phase} 批 ${b.cases.length} 条${b.enforced ? '' : '（未分期）'}${reuse}`);
  }
  if (report.accepted.length > 0) {
    const suffix = report.dryRun ? '（dry-run，未落盘）' : '';
    say(
      `\n采纳 ${report.accepted.length} 个${suffix}：${report.accepted.map((p) => p.id).join(', ')}`,
    );
  }
  for (const p of report.pending ?? []) {
    // 这一行就是「下一步敲什么」。只写「待批」而不给命令，人得自己去翻文档，
    // 而审批闸的全部意义就是「一条命令能放行」
    say(
      `\n待批 ${p.id} → ${p.target}（L${p.level} 结构改动）—— 人批之后跑：` +
        `rsi accept --pending ${p.id}`,
    );
  }
  for (const r of report.rejected) say(`  拒绝 ${r.proposal.id}：${r.reason}`);
}

/**
 * 「差在哪」的下一步 —— 门只说得出哪条用例退步，说不出行为上差了什么。
 *
 * 刻意**只给命令、不自动 diff**：评测默认不落 trace（`runSuite` 的 `keepTraces: false`
 * 是刻意的，否则 `traces.jsonl` 会被几十上百条跑分撑成垃圾场）。默认配置下自动 diff
 * 拿不到任何一条 trace，会静默变成空操作 —— 而一个大多数时候什么都不做的自动化，
 * 比一条说清前提的命令有害。
 */
function diffHint(v: VerifyOutcome): string | undefined {
  const baselineIds = new Map(v.baseline.cases.map((c) => [c.name, c.traceId]));
  for (const name of v.gate.regressedCases) {
    const a = baselineIds.get(name);
    const b = v.candidate.cases.find((c) => c.name === name)?.traceId;
    if (a !== undefined && b !== undefined) {
      return `想看「${name}」差在哪：harness diff ${a} ${b}（需那两次跑都开了 --keep-traces）`;
    }
  }
  return undefined;
}

/**
 * 预算行。
 *
 * 抽成纯函数只为一件事：**「这个数是下界」必须能被断言**。模型未定价时 `spentUsd`
 * 来自余额差额（`Budget.reconcile`），而余额只有两位小数、结算还滞后几秒 —— 它只能
 * 证明「至少花了这么多」。上一行「本轮成本」早就标了「账单下界」，这一行原来没标，
 * 于是同一份报告里同一个数有两种读法，读者会拿它算「还剩多少额度」。
 *
 * 判据用 `costKnown === false && billed !== undefined`，不是只看 `billed`：有账单但
 * 读数可信（模型在价格表里、账单只用来校准）时，`spentUsd` 是估算值，不是下界。
 */
export function budgetLine(report: CycleReport): string | undefined {
  const b = report.budget;
  if (b === undefined) return undefined;
  // spentUsd 是**跨轮累计**（`--rounds` 下上限只在整次运行上生效），措辞必须跟着变，
  // 否则第 3 轮会显示「预算 12.4 / 5 —— 本轮提前收工」，读起来像闸每轮都失灵
  const lower = report.costKnown === false && report.billed !== undefined ? '（下界）' : '';
  const usdPart =
    b.limitUsd !== undefined ? `累计已花${lower} ${usd(b.spentUsd)} / 上限 ${usd(b.limitUsd)}` : '';
  const tokenPart =
    b.limitTokens !== undefined ? `${b.spentTokens ?? 0} / ${b.limitTokens} token` : '';
  return `预算：${[usdPart, tokenPart].filter((x) => x !== '').join('，')}${stopNote(b)}`;
}

/**
 * 预算闸的收工说明。
 *
 * `blind` 与「钱花完了」必须分开说：前者的下一步是去配 pricing 或加 `--max-tokens`，
 * 后者是加预算。混成一句「预算用完」，人会以为加钱就能继续 —— 而加多少都不管用。
 */
function stopNote(b: NonNullable<CycleReport['budget']>): string {
  if (!b.stopped) return '';
  switch (b.stoppedBy) {
    case 'tokens':
      return ' —— token 闸已到，不再开下一轮';
    case 'blind':
      return ' —— 美元闸读不出成本（模型未定价且没给 --max-tokens），停下以免继续花看不见的钱';
    case 'usd':
    case undefined:
      return ' —— 已用完，不再开下一轮';
  }
}
