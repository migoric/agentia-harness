/**
 * 发布账本：每一次「把资产推到远端」（发布 / 金丝雀 / 回滚）记一条，落
 * `.workspace/rsi/releases.json`。
 *
 * 为什么单独一本账而不是只靠 journal：journal 记的是**本地采纳**，它不知道改动有没有
 * 真的上了远端、上到了哪个槽（已发布那份 / 变体槽）、远端当时的正文 digest 是多少。
 * 而「采纳 = 发布，且可回滚」这条判据要回答的正是这三个问题 —— 尤其回滚：回滚本身
 * 也是一次发布（把上一版推回去），必须同样留痕，否则账本上会看到「采纳了却没发布过」
 * 或「回滚过但查不到」。
 *
 * 严格读：文件不存在 = 还没发布过（空数组）；解析失败 = 拒绝猜，报 `rsi.bad_record`。
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type AssetSet, findAsset } from '../../assets/types.js';
import type { WorkspacePaths } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import { atomicWrite } from '../../util/atomic.js';
import { bodyDigest } from '../verify/remote.js';

export type ReleaseAction = 'publish' | 'canary' | 'rollback';

export interface ReleaseRecord {
  readonly schema: 1;
  /** `rel-<时间 base36>-<3 字节 hex>` */
  readonly id: string;
  readonly at: string;
  readonly action: ReleaseAction;
  /** 写到了哪个变体槽；缺席 = 已发布那份 */
  readonly variant?: string | undefined;
  readonly remoteUrl?: string | undefined;
  /** 资产目标（`agent:<id>`）→ 推送后的正文 digest（与服务端 `promptVersion` 同算法） */
  readonly digests: Readonly<Record<string, string>>;
  /** 本次推送所依据的资产集指纹（本地口径，用于事后核对「推的是哪一份」） */
  readonly assets?: string | undefined;
  /** 本轮采纳的提案 id（canary / publish 由 rsi job 记） */
  readonly proposalIds?: readonly string[] | undefined;
  readonly cycleIds?: readonly string[] | undefined;
  /** 回滚时被退掉的那条提案 id */
  readonly proposalId?: string | undefined;
  /** 回滚指向的上一版发布记录（若账本里能找到） */
  readonly previousReleaseId?: string | undefined;
  readonly note?: string | undefined;
}

export type ReleaseInput = Omit<ReleaseRecord, 'schema' | 'id' | 'at'> & {
  readonly at?: string | undefined;
};

export function releasesPath(config: WorkspacePaths): string {
  return join(config.workspaceDir, 'rsi', 'releases.json');
}

export function readReleases(config: WorkspacePaths): ReleaseRecord[] {
  const path = releasesPath(config);
  if (!existsSync(path)) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new HarnessError(
      'rsi.bad_record',
      `${path} 不是合法 JSON（${e instanceof Error ? e.message : String(e)}）—— ` +
        '发布账本坏了不能静默跳过：回滚要靠它指认上一版',
      e,
    );
  }
  if (!Array.isArray(raw)) {
    throw new HarnessError('rsi.bad_record', `${path} 应是数组（发布记录列表）`);
  }
  return raw.map((item, i) => recordAt(item, path, i));
}

function recordAt(v: unknown, path: string, i: number): ReleaseRecord {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    throw new HarnessError('rsi.bad_record', `${path} 第 ${i + 1} 条不是对象`);
  }
  const o = v as Record<string, unknown>;
  if (typeof o.id !== 'string' || typeof o.at !== 'string' || typeof o.action !== 'string') {
    throw new HarnessError('rsi.bad_record', `${path} 第 ${i + 1} 条缺少 id / at / action`);
  }
  const digests =
    typeof o.digests === 'object' && o.digests !== null && !Array.isArray(o.digests)
      ? (o.digests as Record<string, string>)
      : {};
  return {
    schema: 1,
    id: o.id,
    at: o.at,
    action: o.action as ReleaseAction,
    ...(typeof o.variant === 'string' ? { variant: o.variant } : {}),
    ...(typeof o.remoteUrl === 'string' ? { remoteUrl: o.remoteUrl } : {}),
    digests,
    ...(typeof o.assets === 'string' ? { assets: o.assets } : {}),
    ...(Array.isArray(o.proposalIds)
      ? { proposalIds: o.proposalIds.filter((x): x is string => typeof x === 'string') }
      : {}),
    ...(Array.isArray(o.cycleIds)
      ? { cycleIds: o.cycleIds.filter((x): x is string => typeof x === 'string') }
      : {}),
    ...(typeof o.proposalId === 'string' ? { proposalId: o.proposalId } : {}),
    ...(typeof o.previousReleaseId === 'string' ? { previousReleaseId: o.previousReleaseId } : {}),
    ...(typeof o.note === 'string' ? { note: o.note } : {}),
  };
}

export function appendRelease(config: WorkspacePaths, input: ReleaseInput): ReleaseRecord {
  const at = input.at ?? new Date().toISOString();
  const id = `rel-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  const record: ReleaseRecord = {
    schema: 1,
    id,
    at,
    action: input.action,
    digests: { ...input.digests },
    ...(input.variant !== undefined ? { variant: input.variant } : {}),
    ...(input.remoteUrl !== undefined ? { remoteUrl: input.remoteUrl } : {}),
    ...(input.assets !== undefined ? { assets: input.assets } : {}),
    ...(input.proposalIds !== undefined ? { proposalIds: [...input.proposalIds] } : {}),
    ...(input.cycleIds !== undefined ? { cycleIds: [...input.cycleIds] } : {}),
    ...(input.proposalId !== undefined ? { proposalId: input.proposalId } : {}),
    ...(input.previousReleaseId !== undefined
      ? { previousReleaseId: input.previousReleaseId }
      : {}),
    ...(input.note !== undefined ? { note: input.note } : {}),
  };
  const all = [...readReleases(config), record];
  const path = releasesPath(config);
  mkdirSync(dirname(path), { recursive: true });
  atomicWrite(path, `${JSON.stringify(all, null, 2)}\n`);
  return record;
}

/** 新在前 */
export function listReleases(config: WorkspacePaths, limit = 50): ReleaseRecord[] {
  const n = Math.max(1, Math.min(Math.trunc(limit), 500));
  return [...readReleases(config)].reverse().slice(0, n);
}

/**
 * 按 `config.remote.prompts` 的映射算每个目标的正文 digest。
 *
 * digest 用 `bodyDigest`（与服务端 `promptVersion` 同算法），于是账本上的值可以直接
 * 与线上 trace 的 `promptVersion` 对上 —— 这是「账上说的那一版就是线上跑的那一版」的
 * 可核对形式。没配 remote 或资产里没有某个目标时，该目标缺席（不写假 0）。
 */
export function digestsOf(
  config: WorkspacePaths & {
    readonly remote?: { readonly prompts: Readonly<Record<string, string>> };
  },
  assets: AssetSet,
): Record<string, string> {
  const prompts = config.remote?.prompts ?? {};
  const out: Record<string, string> = {};
  for (const target of Object.keys(prompts).sort()) {
    const found = findAsset(assets, target);
    if (found !== undefined) out[target] = bodyDigest(found.body);
  }
  return out;
}
