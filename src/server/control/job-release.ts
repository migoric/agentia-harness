/**
 * 发布任务（`release`）：把本地资产推到远端的某个槽（`publish`，配了变体就是
 * `canary`），或回滚最近一次采纳（`rollback`：本地退 + 远端推 + 记发布账本）。
 */
import { discoverAssets } from '../../assets/discover.js';
import { HarnessError } from '../../errors.js';
import { revertLast } from '../../rsi/accept/accept.js';
import { appendRelease, digestsOf, listReleases } from '../../rsi/accept/releases.js';
import {
  pushRemoteAssets,
  type RemoteSpec,
  resolveRemote,
} from '../../rsi/verify/remote-session.js';
import type { JobResult, RunBase } from './job-base.js';

export interface ReleaseJobParams {
  readonly action: 'publish' | 'rollback';
  readonly remote?: RemoteSpec | undefined;
  /** 回滚指定提案（要求它仍是最近一条可回滚的采纳） */
  readonly proposalId?: string | undefined;
  readonly reason?: string | undefined;
}

/**
 * 发布任务（`release`）：把本地资产推到一个槽（publish / canary），或回滚最近一次采纳
 * （rollback：先退本地、再推远端、记发布账本）。
 *
 * 两条动作都记入 `releases.json`：回滚本身也是一次发布（把上一版推回去），账本上
 * 必须能看到「采纳 → 发布 → 回滚」整条线，而不是只看见采纳。
 */
export async function runReleaseJob(base: RunBase, p: ReleaseJobParams): Promise<JobResult> {
  const config = base.config;
  if (p.action === 'publish') {
    if (p.remote === undefined) {
      throw new HarnessError('control.invalid', 'publish 需要 remote（推到哪台服务的哪个槽）');
    }
    const effective = resolveRemote(config, p.remote);
    await pushRemoteAssets({
      config,
      assets: base.assets,
      spec: p.remote,
      force: true,
      onNote: (message) => base.onProgress?.(message),
    });
    const record = appendRelease(config, {
      action: effective.variant !== undefined ? 'canary' : 'publish',
      ...(effective.variant !== undefined ? { variant: effective.variant } : {}),
      remoteUrl: effective.url,
      digests: digestsOf(config, base.assets),
      assets: base.assets.fingerprint,
      note: p.reason ?? 'release 任务推送',
    });
    return {
      ok: true,
      summary: {
        action: record.action,
        releaseId: record.id,
        remoteUrl: record.remoteUrl ?? null,
        variant: record.variant ?? null,
        digests: record.digests,
      },
    };
  }

  // rollback：本地先退（revertLast 自带指纹校验：之后有人手改过会拒绝），再按需推远端
  const reverted = revertLast(config, p.proposalId);
  const after = discoverAssets({
    skills: config.skillsDir,
    agents: config.agentsDir,
    tools: config.toolsDir,
  });
  const previousReleaseId = listReleases(config, 1)[0]?.id;
  let effective: ReturnType<typeof resolveRemote> | undefined;
  if (p.remote !== undefined) {
    effective = resolveRemote(config, p.remote);
    await pushRemoteAssets({
      config,
      assets: after,
      spec: p.remote,
      force: true,
      onNote: (message) => base.onProgress?.(message),
    });
  }
  const record = appendRelease(config, {
    action: 'rollback',
    ...(effective?.variant !== undefined ? { variant: effective.variant } : {}),
    ...(effective !== undefined ? { remoteUrl: effective.url } : {}),
    digests: digestsOf(config, after),
    assets: after.fingerprint,
    proposalId: reverted.entry.proposalId,
    ...(previousReleaseId !== undefined ? { previousReleaseId } : {}),
    note: p.reason ?? 'release 任务回滚',
  });
  return {
    ok: true,
    summary: {
      action: 'rollback',
      reverted: reverted.entry.proposalId,
      target: reverted.entry.target,
      pushed: effective !== undefined,
      ...(effective !== undefined ? { remoteUrl: effective.url } : {}),
      releaseId: record.id,
      digests: record.digests,
    },
  };
}
