/**
 * 手写提案、手写采纳、回滚 —— 三条**不由模型驱动**的入口。
 *
 * 从 `rsi.ts` 拆出来：那个文件负责「一轮怎么跑」（提案 → 验证 → 门 → 留出集），
 * 而这三条是「人直接干预」。400 行守卫只是把这件事说出来了。
 *
 * 一条不变量必须跟着搬过来：**手写提案也过完整的两遍评测 + 回归门**。来源可以变，门不能变。
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ModelClient } from '@migor/agentia';
import { describeError, HarnessError } from '../../../errors.js';
import { splitReport, subsetReport } from '../../../evals/report/split.js';
import { runSuite } from '../../../evals/run/run.js';
import { acceptManually, acceptProposal, revertLast } from '../../../rsi/accept/accept.js';
import { fileHash, readApproval, removeApproval } from '../../../rsi/accept/approval.js';
import { assertBeforeMatches, readProposal, writeProposal } from '../../../rsi/accept/manual.js';
import { Budget } from '../../../rsi/budget/budget.js';
import { attribute, collectFailures } from '../../../rsi/detect/attribute.js';
import { makeCycleId } from '../../../rsi/loop.js';
import { writeCycle } from '../../../rsi/record/cycles.js';
import type { CycleReport, HoldoutResult } from '../../../rsi/types.js';
import { validateHoldout } from '../../../rsi/verify/holdout.js';
import {
  appendHoldoutUse,
  holdoutProgress,
  pickHoldoutBatch,
} from '../../../rsi/verify/holdout-batch.js';
import { promoteHoldoutCases, withPromotion } from '../../../rsi/verify/promote.js';
import { isWorthAccepting, verifyProposal } from '../../../rsi/verify/verify.js';
import { boolFlag, strFlag } from '../../args.js';
import { assetsOf, type CliContext } from '../../context.js';
import type { RemoteStage } from '../../remote/remote-stage.js';
import { json, say, warn } from '../../render/output.js';
import { tuningOf } from '../run.js';
import { announceRecovery } from './recover.js';

/**
 * 应用一条**待批**提案（`rsi accept --pending <id>`）。
 *
 * 与 `accept --from` 的差别只有一处，但很关键：**不重跑评测**。这条路的前提是
 * 「这条提案当初已经过门，人只是没让它落盘」（`--require-approval`）——
 * 再验一遍既贵又会引入新的采样噪声，让「人批过的东西」与「当初验证的东西」变成两份。
 *
 * 所以只守一条：**资产在这期间没被改过**。`beforeHash` 是批准那一刻的指纹，
 * `commitAccept` 里还有一道逐字比对；两道都过才写。不一致就拒绝 ——
 * 宁可让人重跑一轮，也不要按一份旧候选覆盖一份新正文。
 *
 * 这条路径**不需要模型凭据**：应用一份已定的补丁是纯文件操作，而「人半夜拿手机
 * 登一台没配 key 的机器放行」正是审批闸要支持的场景。
 */
export function acceptPending(ctx: CliContext, id: string): number {
  announceRecovery(ctx.config);
  const rec = readApproval(ctx.config, id);
  const assets = assetsOf(ctx);
  const current = readFileSync(rec.file, 'utf8');
  if (fileHash(current) !== rec.beforeHash) {
    warn(
      `资产在批准之后被改过：${rec.file}\n` +
        `  批准时指纹 ${rec.beforeHash}，现在是 ${fileHash(current)} —— 不按旧候选覆盖。\n` +
        '  重新跑一轮 RSI（这个改动也许已经不再需要），或确认内容后手工应用。',
    );
    return 1;
  }
  const { entry } = acceptManually(
    ctx.config,
    assets,
    rec.proposal,
    `人工批准（L${rec.level}；当初：${rec.reason}）`,
  );
  removeApproval(ctx.config, id);
  say(`已应用 ${entry.proposalId} → ${entry.target}（L${rec.level} 结构改动）`);
  say('回滚：rsi revert（与自动采纳走同一条账本）');
  return 0;
}

function fromFlag(ctx: CliContext, sub: string): string {
  const p = strFlag(ctx.flags, 'from');
  if (p === undefined) {
    throw new HarnessError('config.invalid', `rsi ${sub} 需要 --from <提案.json>`);
  }
  return resolve(ctx.root, p);
}

/** 登记一份手写的 L1 提案。只校验与落盘，不调模型、不改源文件 */
export function proposeFrom(ctx: CliContext): number {
  const proposal = readProposal(fromFlag(ctx, 'propose'));
  // 早失败：`accept --from` 要跑完全量基线（十几分钟、真金）才轮到 `applyPatch` 判
  // `before`。人手写正文最常见的错是多/少一个空行 —— 在这里说清，别用一轮基线换一条错话
  assertBeforeMatches(proposal, assetsOf(ctx));
  const path = writeProposal(ctx.config, proposal);
  if (boolFlag(ctx.flags, 'json')) json({ id: proposal.id, path });
  else say(`已登记手写提案 ${proposal.id} → ${path}`);
  return 0;
}

/**
 * 采纳手写提案。**同样跑完整的两遍评测 + 回归门** —— 来源可以变，门不能变。
 *
 * 没有 `--yes` 之类的跳门开关是刻意的：`acceptManually` 作为库 API 存在，但把它
 * 暴露成 CLI 选项，等于给「评测门在 RSI 写权限之外」这条不变量开后门。
 */
export async function acceptFrom(
  ctx: CliContext,
  client?: ModelClient,
  remote?: RemoteStage,
): Promise<number> {
  // 手写采纳也是写入口：上一次中断的中间态要先补齐，否则这次的「最近一条采纳」
  // 基准会落在一条不存在的记录上
  announceRecovery(ctx.config);
  const proposal = readProposal(fromFlag(ctx, 'accept'));
  // 轮次 id 先生成：留出集消耗账要用它，而记账发生在 `writeCycle` **之前** ——
  // 反过来的话，写记录失败会让这一批在账上"看起来没用过"，下一轮白送一次复用
  const cycleId = makeCycleId();
  const assets = assetsOf(ctx);
  const shared = {
    config: ctx.config,
    assets,
    ...(remote !== undefined ? { stage: remote.stage, runner: remote.runner } : {}),
    ...(client !== undefined ? { client } : {}),
    ...(ctx.agent !== undefined ? { agent: ctx.agent } : {}),
    ...tuningOf(ctx, assets),
  };
  const fullBaseline = await runSuite(shared);
  const views = splitReport(fullBaseline);
  // 成本口径与自动 RSI 一致：基线 + 候选（+ 留出集候选）。走同一个 `Budget` 而不是
  // 在这里再写一遍累加 —— 「花费怎么算」只能有一处定义，否则两条路径迟早对不上
  const budget = new Budget();
  budget.charge(fullBaseline.costUsd, fullBaseline.costKnown, fullBaseline.tokens);
  // 失败模式也按自动路径的口径算（train 视图 + 同一套归因规则）：手写轮次此前写
  // `modes: []`，而 `mode-history.ts` 把这个空数组读成「那一轮绿过」—— 于是一次手工
  // 尝试会把连续失败的计数截断。归因是纯函数，不花钱，没有理由不记。
  const modes = attribute(collectFailures(views.train)).filter((m) => m.kind !== 'engineering');

  let outcome = await verifyProposal({
    ...shared,
    baseline: views.train,
    proposal,
    only: views.trainCases,
  });
  budget.charge(outcome.candidate.costUsd, outcome.candidate.costKnown, outcome.candidate.tokens);

  /**
   * 拒绝也要落轮次。
   *
   * 门拒 / 没变好 / 留出集不可用 / 留出集不通过 —— 这四种都是**验过**的尝试，区别只在
   * 结论。此前它们在各自的分支里直接 `return 1`：cycle、journal、账本三处都没有记录，
   * 于是「门拒的提案要变成教训」这条只对自动路径成立 —— 人手同一条改动被门拦下十次，
   * 账本一次都学不到（真机 2026-12-06 复现：同形回归被门拦下，账本条数不变）。
   *
   * 反方向的风险是「手工实验污染教训」，但账本只把 `not_realized` 收进提示词，
   * 而一次门拒恰好就是「这样改会打坏别的用例」—— 那正是该被记住的那一条。
   */
  /**
   * 这一轮用掉的留出集批次。
   *
   * 声明在 `reject` 之前：否决也要把它写进轮次记录 —— 它记录的是「这一批被看过」，
   * 与结论无关（见 `holdout-batch.ts` 的第 1 条纪律）。
   */
  let holdoutBatch: CycleReport['holdoutBatch'];
  const reject = (reason: string): number => {
    try {
      writeCycle(
        ctx.config,
        {
          modes,
          proposals: [proposal],
          verified: [outcome],
          accepted: [],
          rejected: [{ proposal, reason }],
          baseline: fullBaseline,
          dryRun: false,
          costUsd: budget.spentUsd,
          costKnown: budget.costKnown,
          tokens: budget.spentTokens,
          budget: undefined,
          ...(holdoutBatch === undefined ? {} : { holdoutBatch }),
        },
        cycleId,
      );
    } catch (e) {
      // 拒绝本来就是失败路径：记录写不上不能再盖掉原因，但要说清「这次尝试没留下证据」
      warn(`轮次记录写入失败（这次拒绝不会进账本）：${describeError(e)}`);
    }
    return 1;
  };

  if (!outcome.gate.ok) {
    warn(`train 验证门未通过，拒绝采纳 ${proposal.id}：${outcome.gate.reason}`);
    return reject(outcome.gate.reason);
  }
  // 与自动 RSI 同一道「必须真的变好」检查 —— 手写提案不许靠 no-op 改动混进 git 历史
  if (!isWorthAccepting(outcome)) {
    warn(`提案 ${proposal.id} 没有任何用例变好（仅"没变差"），拒绝采纳`);
    return reject(outcome.gate.reason);
  }
  const dryRun = boolFlag(ctx.flags, 'dry-run');
  if (views.holdout !== undefined) {
    // 与自动 RSI **同一条**分批规则：手写提案不是绕开消耗账的后门。
    // 否则「自动路径的留出集用完了」只对自动路径成立，人对同一条门就免费了
    const progress = holdoutProgress(ctx.config, views.holdout.cases);
    const pick = pickHoldoutBatch(progress);
    if (!pick.ok) {
      warn(`留出集不可用，拒绝采纳 ${proposal.id}：${pick.reason}`);
      return reject(pick.reason);
    }
    let holdout: HoldoutResult;
    try {
      holdout = await validateHoldout({
        ...shared,
        proposal,
        // 基线**跟着批次一起收窄** —— 与 `runHoldoutStage` 同口径（那里的注释写过原因）。
        // 不这么做，门会先报 `case_set_changed`（「仅基线有 hold01、hold04…」）：那不是
        // 判定标准变了，是两边比的不是同一批。真机 2026-12-06：手写路径在分批留出集上
        // 因此**永远过不了**，而自动路径一直是好的。
        baseline: subsetReport(views.holdout, pick.batch.cases),
        cases: pick.batch.cases,
      });
    } catch (e) {
      // 与 runCycle 同口径：验证本身出问题记为「拒绝」，不让命令以异常退出
      const why = e instanceof Error ? e.message : String(e);
      warn(`留出集验证失败，拒绝采纳 ${proposal.id}：${why}`);
      return reject(why);
    }
    budget.charge(holdout.candidate.costUsd, holdout.candidate.costKnown, holdout.candidate.tokens);
    // 抓到的用例回流成 train —— 与自动路径（`holdout-stage.ts`）共用同一个函数：
    // 手工提案不是绕开「否决也要留下资产」的后门，否则同一批留出集可以被人反复撞
    const catching = holdout.gate.ok ? [] : holdout.gate.regressedCases;
    const promote = promoteHoldoutCases(ctx.config, catching, { write: !dryRun });
    holdout = { ...holdout, gate: withPromotion(holdout.gate, promote, dryRun) };
    outcome = { ...outcome, holdout };
    // 消耗记账**与结果无关**：这次观测已经发生。此前这一句排在 `isWorthAccepting`
    // 之后，于是一条被留出集否决的手工提案不消耗批次 —— 同一批能被无限次复用，
    // 而那正是分批要挡的「免费重复抽样」（真机 2026-12-06 撞上：否决之后账本没动）
    appendHoldoutUse(ctx.config, {
      at: Date.now(),
      cycleId,
      proposalId: proposal.id,
      phase: pick.batch.phase,
      cases: pick.batch.cases,
      passed: holdout.gate.ok,
      reason: holdout.gate.reason,
    });
    holdoutBatch = {
      phase: pick.batch.phase,
      cases: pick.batch.cases,
      priorUses: pick.batch.used,
      enforced: progress.enforced,
      ...(promote.promoted.length === 0 ? {} : { promoted: promote.promoted.map((c) => c.name) }),
    };
    if (!isWorthAccepting(outcome)) {
      warn(`留出集未通过，拒绝采纳 ${proposal.id}：${holdout.gate.reason}`);
      return reject(holdout.gate.reason);
    }
    say(`留出集验证通过：${holdout.gate.reason}`);
  }
  if (dryRun) {
    say(`dry-run：${proposal.id} 过了门，未落盘（${outcome.gate.reason}）`);
  } else {
    const { entry } = acceptProposal(ctx.config, assets, outcome);
    say(`已采纳 ${entry.proposalId} → ${entry.target}（${entry.reason}）`);
    // 本地落盘完成之后才推远端：反过来的话「推送成功、采纳失败」会让远端跑着
    // 一个账本里没有的版本。推送失败会抛出来 —— 本地已采纳而远端是旧的，下一轮
    // 预检会报漂移，能修（--sync-remote）
    if (remote !== undefined) {
      await remote.push(assetsOf(ctx));
      say('已推到远端并重载');
    }
  }
  // 手工采纳也要落一份轮次记录：`rsi regress` 的基准取自 cycle JSON 的 candidate，
  // 没有记录就只能报「找不到基准」—— 而那意味着手工采纳的改动永远监测不到
  try {
    writeCycle(
      ctx.config,
      {
        modes,
        proposals: [proposal],
        verified: [outcome],
        accepted: [proposal],
        rejected: [],
        baseline: fullBaseline,
        dryRun,
        costUsd: budget.spentUsd,
        costKnown: budget.costKnown,
        tokens: budget.spentTokens,
        budget: undefined,
        ...(holdoutBatch === undefined ? {} : { holdoutBatch }),
      },
      cycleId,
    );
  } catch (e) {
    // 采纳已经落盘了，记录写失败不能反过来把这条命令判死 —— 但要喊出来：
    // 缺这条记录等于这条改动以后没法做回归监测
    warn(`轮次记录写入失败（采纳已生效，但 rsi regress 将找不到基准）：${describeError(e)}`);
  }
  return 0;
}

export function revert(ctx: CliContext, id: string | undefined): number {
  announceRecovery(ctx.config);
  const r = revertLast(ctx.config, id);
  say(`已回滚 ${r.entry.proposalId}：${r.entry.target}`);
  // 回滚只改本地文件。配了 remote 的工程如果不说这一句，远端会继续跑被回滚掉的版本，
  // 而本地账本写着「已回滚」—— 两个真相，且都很容易让人相信
  if (ctx.config.remote !== undefined) {
    warn(
      '远端没有跟着回滚：它还在跑回滚前的提示词。要让它同步，先确认「本地这份就是要部署的」，' +
        '再跑 `rsi --remote <url> --sync-remote`（会写文件 + 重载）。',
    );
  }
  return 0;
}
