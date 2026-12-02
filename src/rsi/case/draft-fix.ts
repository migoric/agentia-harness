import { setFingerprint } from '../../assets/discover.js';
import { type AssetSet, findAsset } from '../../assets/types.js';
import type { HarnessConfig } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import { fingerprint } from '../../util/hash.js';
import { revertAsset } from '../propose/settings.js';
import { liveAccepted, readJournal } from '../record/journal.js';
import type { JournalEntry } from '../types.js';
import { renderFile } from '../verify/verify.js';

/**
 * 「这次修复是哪一条」以及「修复之前的资产集是什么样」。
 *
 * 两件事都很小，但都不该由人手工回溯：红跑的起点必须**机械可推导**，否则红绿双跑
 * 变成「拿一份我以为的旧资产」在跑，而那种错误的症状是红跑失败的原因其实是资产不对。
 */

/** 最近一条仍生效的采纳（或指定 id）—— 它就是「这次修复」 */
export function resolveFix(config: HarnessConfig, from?: string): JournalEntry {
  const entries = readJournal(config);
  const live = liveAccepted(entries, 'asset');
  if (from === undefined) {
    const last = live[live.length - 1];
    if (last === undefined) {
      throw new HarnessError(
        'rsi.no_signal',
        'journal 里没有仍生效的采纳 —— 先跑一轮 RSI（或 rsi accept），再起草断言',
      );
    }
    return last;
  }
  const hit = live.find((e) => e.proposalId === from);
  if (hit === undefined) {
    throw new HarnessError(
      'rsi.no_signal',
      `${from} 不是一条仍生效的采纳（可能已被回滚，或 id 写错）`,
    );
  }
  return hit;
}

/**
 * 修复前的资产集：把那一份资产退回采纳前的样子。
 *
 * 只退**一条**采纳：`--case` 只对应当前这条修复。若这之后同一条资产又被改过，
 * 起点就不确定了 —— 那时报错让人用 `--from` 指定，而不是拿一个猜出来的起点
 * 去跑红绿（红跑失败的原因会变成「资产被改坏了」）。
 */
export function assetsBeforeFix(assets: AssetSet, entry: JournalEntry): AssetSet {
  const asset = findAsset(assets, entry.target);
  if (asset === undefined) {
    throw new HarnessError('asset.missing', `采纳记录指向的资产 "${entry.target}" 已不存在`);
  }
  if (asset.body !== entry.after) {
    throw new HarnessError(
      'asset.invalid',
      `${entry.target} 的正文在采纳之后又被改过 —— 红跑的起点不确定。` +
        '用 `--from` 指定那次采纳之后紧接着的那一条，或先把资产退回去',
    );
  }
  // 正文本身也要退回：journal 记了 before/after 两份正文，而 frontmatter 旋钮由
  // `revertAsset` 单独处理（两者是不同的东西：一个在文件下半部分，一个在上半部分）
  //
  // 指纹按「退回去之后磁盘上该是什么」现算，而不是留一个假值：它会进红跑的报告，
  // 而报告里那个指纹是「这条 run 跑的是哪份资产」的唯一凭据。
  const settingsBefore = entry.settingsBefore ?? {};
  const removeKeys = Object.keys(entry.settings ?? {}).filter((k) => !(k in settingsBefore));
  const reverted = {
    ...revertAsset(asset, entry.settings ?? {}, settingsBefore),
    body: entry.before,
    fingerprint: fingerprint(renderFile(asset.path, entry.before, settingsBefore, removeKeys)),
  };
  const swap = <T extends { name: string; kind: string }>(list: readonly T[]): T[] =>
    list.map((a) =>
      `${a.kind}:${a.name}` === entry.target ? ({ ...reverted } as unknown as T) : a,
    );
  const skills = swap(assets.skills);
  const agents = swap(assets.agents);
  // 指纹必须与 `discoverAssets` 同一口径（含桩）。少算桩的后果不是「算错了」而是
  // 「同一套资产有两个指纹」，而红跑报告里那个指纹正是「这条 run 跑的是哪份资产」
  // 的唯一凭据 —— 两个口径并存等于让凭据失去可比性。
  const stubs = assets.stubs ?? [];
  return {
    ...assets,
    skills,
    agents,
    fingerprint: setFingerprint(
      skills as readonly { name: string; fingerprint: string }[],
      agents as readonly { name: string; fingerprint: string }[],
      stubs as readonly { name: string; fingerprint: string }[],
    ),
  };
}
