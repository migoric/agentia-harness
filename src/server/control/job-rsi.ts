/**
 * RSI 任务的运行体：与 CLI 的 `runRounds` 同一口径；传 `remote` 时把候选写进服务
 * （变体槽或已发布那份），采纳后推送并记入发布账本。
 */
import type { AssetSet } from '../../assets/types.js';
import { HarnessError } from '../../errors.js';
import { appendRelease, digestsOf, type ReleaseRecord } from '../../rsi/accept/releases.js';
import { runRounds } from '../../rsi/cycle/rounds.js';
import type { KnobLevel } from '../../rsi/propose/knobs.js';
import { LlmProposer } from '../../rsi/propose/propose.js';
import {
  openRemoteStage,
  type RemoteSpec,
  resolveRemote,
} from '../../rsi/verify/remote-session.js';
import { guardTuning, type JobResult, judgeFrom, type RunBase } from './job-base.js';

export interface RsiJobParams {
  readonly rounds?: number | undefined;
  readonly maxModes?: number | undefined;
  readonly maxVerify?: number | undefined;
  /** 候选搜索上限（1–6），见 CycleOptions.search */
  readonly search?: number | undefined;
  readonly maxCostUsd?: number | undefined;
  readonly maxTokens?: number | undefined;
  readonly dryRun?: boolean | undefined;
  readonly noPromote?: boolean | undefined;
  readonly knobs?: KnobLevel | undefined;
  readonly requireApproval?: KnobLevel | undefined;
  readonly repeat?: number | undefined;
  readonly judge?: boolean | string | undefined;
  /** 连远端跑（候选写进服务/变体槽，采纳后推送并记发布账本） */
  readonly remote?: RemoteSpec | undefined;
}

export async function runRsiJob(base: RunBase, p: RsiJobParams): Promise<JobResult> {
  const rounds = p.rounds ?? 1;
  if (p.dryRun === true && rounds > 1) {
    throw new HarnessError(
      'control.invalid',
      'dryRun 与多轮不能同时用：dry-run 不落盘，资产没变，后面几轮只会重复第一轮',
    );
  }
  const judge = judgeFrom(p.judge, base.config, base.assets, base.agent);
  const remote =
    p.remote === undefined
      ? undefined
      : await openRemoteStage({
          config: base.config,
          assets: base.assets,
          spec: p.remote,
          needsStaging: true,
          onNote: (message) => base.onProgress?.(message),
          ...(base.signal !== undefined ? { signal: base.signal } : {}),
        });
  // 远端模式下每采纳一次就推一次：不推的话服务还跑着旧提示词，下一轮预检立刻报漂移
  let afterAssets: AssetSet = base.assets;
  const result = await runRounds({
    config: base.config,
    assets: base.assets,
    ...(base.agent !== undefined ? { agent: base.agent } : {}),
    ...(base.client !== undefined ? { client: base.client } : {}),
    ...(base.signal !== undefined ? { signal: base.signal } : {}),
    rounds,
    makeProposer: () =>
      new LlmProposer(base.config, {
        ...(p.maxModes !== undefined ? { maxModes: p.maxModes } : {}),
        onSkip: (_id, reason) => base.onProgress?.(`跳过提案：${reason}`),
      }),
    ...(p.maxVerify !== undefined ? { maxVerify: p.maxVerify } : {}),
    ...(p.search !== undefined ? { search: p.search } : {}),
    ...(p.maxCostUsd !== undefined ? { maxCostUsd: p.maxCostUsd } : {}),
    ...(p.maxTokens !== undefined ? { maxTokens: p.maxTokens } : {}),
    ...(p.dryRun === true ? { dryRun: true } : {}),
    ...(p.noPromote === true ? { noPromoteHoldout: true } : {}),
    ...(p.knobs !== undefined && p.knobs > 0 ? { knobLevel: p.knobs } : {}),
    ...(p.requireApproval !== undefined ? { requireApprovalLevel: p.requireApproval } : {}),
    ...guardTuning(base, judge),
    onRound: (report, i) => {
      base.onProgress?.(`完成第 ${i + 1}/${rounds} 轮`);
      void report;
    },
    ...(remote !== undefined
      ? {
          stage: remote.stage,
          runner: remote.runner,
          allowedTargets: (target: string) => remote.canStage(target),
          onAcceptedAssets: async (next: AssetSet) => {
            await remote.push(next);
            afterAssets = next;
          },
        }
      : {}),
  });
  const onlineNote = remote === undefined ? undefined : await remote.verifyOnline();
  let release: ReleaseRecord | undefined;
  if (remote !== undefined && p.remote !== undefined && result.acceptedRounds > 0) {
    const effective = resolveRemote(base.config, p.remote);
    const proposalIds = result.rounds.flatMap((r) => r.accepted.map((pr) => pr.id));
    release = appendRelease(base.config, {
      action: effective.variant !== undefined ? 'canary' : 'publish',
      ...(effective.variant !== undefined ? { variant: effective.variant } : {}),
      remoteUrl: effective.url,
      digests: digestsOf(base.config, afterAssets),
      assets: afterAssets.fingerprint,
      proposalIds,
      cycleIds: result.rounds.map((r) => r.cycleId),
      note: 'rsi 采纳后推送',
    });
  }
  return {
    ok: result.acceptedRounds > 0 || result.stopReason === 'no_failures',
    summary: {
      rounds: result.rounds.length,
      acceptedRounds: result.acceptedRounds,
      stopReason: result.stopReason,
      costUsd: result.costUsd,
      costKnown: result.costKnown,
      tokens: result.tokens,
      cycles: result.rounds.map((r) => r.cycleId),
      ...(onlineNote !== undefined ? { onlineNote } : {}),
      ...(release !== undefined
        ? {
            release: {
              id: release.id,
              action: release.action,
              ...(release.variant !== undefined ? { variant: release.variant } : {}),
            },
          }
        : {}),
    },
  };
}
