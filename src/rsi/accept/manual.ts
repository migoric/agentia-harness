import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type AssetSet, findAsset } from '../../assets/types.js';
import type { WorkspacePaths } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import { atomicWrite } from '../../util/atomic.js';
import { type Fail, objectAt, onlyKeys, readJsonObject, requiredText } from '../../util/shape.js';
import { validateManifest } from '../record/manifest.js';
import { FAILURE_KINDS, type Proposal } from '../types.js';

/** 手写提案与清单都是「配置形状」类失败（退出码 2）——码由本模块定，判定共用 util/shape */
const fail: Fail = (message, cause) => {
  throw new HarnessError('config.invalid', message, cause);
};

/**
 * 手写提案的读写边界。
 *
 * `LlmProposer` 不是唯一的提案来源：人也写得出更好的补丁（他看过线上日志）。
 * 但外部 JSON 是**不可信输入**，而提案最终会写源文件 —— 所以这里拒绝一切
 * 形状不对的字段，缺一个就退出码 2，不靠后续环节兜底。
 *
 * 刻意不提供「跳过验证门直接采纳」的入口：提案来源可以变，门不能变。
 * 门在 `verifyProposal` 里，是纯函数、吃两份评测报告，手写提案也必须过。
 */
export function readProposal(path: string): Proposal {
  return validate(readJsonObject(path, fail), path);
}

export function writeProposal(
  config: Pick<WorkspacePaths, 'workspaceDir'>,
  proposal: Proposal,
): string {
  // id 已经过 validate，这里再防一次（直接调本函数或用别的来源构造时）
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(proposal.id)) {
    throw new HarnessError('config.invalid', `提案 id "${proposal.id}" 不能当文件名`);
  }
  const path = join(config.workspaceDir, 'rsi', 'proposals', `${proposal.id}.json`);
  mkdirSync(dirname(path), { recursive: true });
  atomicWrite(path, `${JSON.stringify(proposal, null, 2)}\n`);
  return path;
}

/**
 * 手写提案的 `before` 必须**逐字**等于资产当前正文。
 *
 * `applyPatch` 里那道检查在 `accept --from` 要等**重跑完全量基线**才轮到 —— 十几分钟
 * 与真金白银，换来一句「有人改过它」。真机 2026-12-06 就是这样浪费了一轮：`before`
 * 比 `asset.body` 多了一个前导空行（正文是剥掉 frontmatter 的，且不带前导换行）。
 *
 * 所以登记时先判一次，并把差异位置说出来。`accept` 那道仍然保留 —— 提案可能在登记
 * 之后才失效，那一次才是权威。
 */
export function assertBeforeMatches(proposal: Proposal, assets: AssetSet): void {
  const asset = findAsset(assets, proposal.patch.target);
  if (asset === undefined) {
    throw new HarnessError('asset.missing', `提案指向不存在的资产 "${proposal.patch.target}"`);
  }
  if (asset.body === proposal.patch.before) return;
  throw new HarnessError(
    'asset.invalid',
    `${proposal.patch.target} 的正文与 patch.before 不一致：${firstDiff(
      proposal.patch.before,
      asset.body,
    )}（patch.before 要写剥掉 frontmatter 后的正文，不带前导空行）`,
  );
}

/** 第一处不同 —— 只报位置与两侧片段，够人一眼看出是多了一个空行还是整段变了 */
function firstDiff(given: string, actual: string): string {
  const n = Math.min(given.length, actual.length);
  for (let i = 0; i < n; i += 1) {
    if (given[i] === actual[i]) continue;
    return `第 ${i} 个字符起不同（给的是 ${JSON.stringify(given.slice(i, i + 24))}，实际是 ${JSON.stringify(actual.slice(i, i + 24))}）`;
  }
  return `前 ${n} 个字符相同、长度不同（给的 ${given.length}，实际 ${actual.length}）`;
}

function validate(raw: unknown, source: string): Proposal {
  const p = objectAt(raw, `${source}: 提案`, fail);
  onlyKeys(
    p,
    source,
    ['id', 'modeId', 'kind', 'rationale', 'layer', 'patch', 'manifest', 'expectMenuChange'],
    fail,
  );
  const q = objectAt(p.patch, `${source}: patch`, fail);
  onlyKeys(q, `${source}.patch`, ['target', 'before', 'after', 'settings'], fail);

  const id = requiredText(p.id, `${source}.id`, fail);
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) {
    throw new HarnessError(
      'config.invalid',
      `${source}.id 只能含字母数字 _ -（它会当文件名用），收到 "${id}"`,
    );
  }
  const kind = p.kind;
  if (typeof kind !== 'string' || !FAILURE_KINDS.includes(kind as (typeof FAILURE_KINDS)[number])) {
    throw new HarnessError('config.invalid', `${source}.kind 不是已知失败类型：${String(kind)}`);
  }
  const target = requiredText(q.target, `${source}.patch.target`, fail);
  if (!/^(skill|agent):[A-Za-z0-9][A-Za-z0-9_-]*$/.test(target)) {
    throw new HarnessError(
      'config.invalid',
      `${source}.patch.target 应写成 "skill:名字" / "agent:名字"，收到 "${target}"`,
    );
  }
  const before = q.before;
  const after = q.after;
  if (typeof before !== 'string' || typeof after !== 'string' || after.trim() === '') {
    throw new HarnessError(
      'config.invalid',
      `${source}.patch: before/after 必须是字符串，且 after 不能为空`,
    );
  }
  if (p.layer !== 'L1') {
    throw new HarnessError(
      'config.invalid',
      `${source}.layer 只能是 "L1"（改代码走 harness patch，不走这里）`,
    );
  }
  // settings 是外部不可信输入：这里只校验形状（字符串字典），白名单归属与值合法性
  // 由 applyPatch 统一判定（单一判据，手写提案与 LLM 提案走同一条路）。
  let settings: Record<string, string> | undefined;
  if (q.settings !== undefined) {
    const so = objectAt(q.settings, `${source}.patch.settings`, fail);
    settings = {};
    for (const [k, v] of Object.entries(so)) {
      if (typeof v !== 'string') {
        throw new HarnessError('config.invalid', `${source}.patch.settings.${k} 必须是字符串`);
      }
      settings[k] = v;
    }
  }
  // 声明「这一改会换掉工具表」—— L2 的**前置条件**。
  //
  // 手写提案此前没有表达它的位置（白名单里没有这个键），于是人工根本提不出一个
  // 能过 L2 门槛的 `tools` 改动：`knobBlocked` 一律以「必须显式写 expect_menu_change」
  // 拒掉。LLM 那份走 frontmatter，手写这份走 JSON —— 两条入口必须能说同一件事。
  if (p.expectMenuChange !== undefined && p.expectMenuChange !== true) {
    throw new HarnessError(
      'config.invalid',
      `${source}.expectMenuChange 只能是 true（不写就是没声明）`,
    );
  }
  const expectMenuChange = p.expectMenuChange === true;
  // 与 `parseProposalBody` 同一条纪律：声明了菜单会变却没改工具表，这句声明是假的
  if (expectMenuChange && settings?.tools === undefined && settings?.businessTools === undefined) {
    throw new HarnessError(
      'config.invalid',
      `${source}: expectMenuChange 为 true 但 patch.settings 里没有 tools / businessTools —— 菜单不会变`,
    );
  }
  return {
    id,
    modeId: requiredText(p.modeId, `${source}.modeId`, fail),
    kind: kind as Proposal['kind'],
    rationale: requiredText(p.rationale, `${source}.rationale`, fail),
    ...(p.manifest !== undefined
      ? { manifest: validateManifest(p.manifest, `${source}.manifest`) }
      : {}),
    ...(expectMenuChange ? { expectMenuChange: true as const } : {}),
    layer: 'L1',
    patch: { target, before, after, ...(settings !== undefined ? { settings } : {}) },
  };
}
