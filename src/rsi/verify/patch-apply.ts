/**
 * 补丁 → 资产集 / 文件内容 —— 从 `verify.ts` 拆出（400 行守卫）。
 *
 * 边界是「判」与「做」：`verify.ts` 回答**该不该采纳**（门、收益、噪声），这里回答
 * **改完之后长什么样**。三处调用方（验证、留出集、采纳/回滚、崩溃恢复）都只认这一份
 * 推导 —— 两处各写一遍，「验证时看到的指纹」与「采纳后 lock 里的指纹」迟早不一致，
 * 那会变成 `harness lock --check` 在采纳后立刻报脏的假阳性。
 */
import { readFileSync } from 'node:fs';
import { setFingerprint } from '../../assets/discover.js';
import { type AssetSet, assetKey, findAsset } from '../../assets/types.js';
import { HarnessError } from '../../errors.js';
import { parseFrontmatter } from '../../util/frontmatter.js';
import { fingerprint } from '../../util/hash.js';
import { MAX_KNOB_LEVEL } from '../propose/knobs.js';
import { allowedSettings, applySettings } from '../propose/settings.js';
import type { AssetPatch } from '../types.js';

/**
 * 把补丁应用到资产集副本上。
 *
 * 指纹必须按**未来落盘后的真实文件内容**算（head 原样保留 + 新正文），否则
 * 「验证时看到的指纹」与「accept 之后 lock 里的指纹」会不一致，
 * `harness lock --check` 会在采纳后立刻报脏 —— 一个自己制造的假阳性。
 */
export function applyPatch(assets: AssetSet, patch: AssetPatch): AssetSet {
  const asset = findAsset(assets, patch.target);
  if (asset === undefined) {
    throw new HarnessError('asset.missing', `补丁指向不存在的资产 "${patch.target}"`);
  }
  if (asset.body !== patch.before) {
    throw new HarnessError(
      'asset.invalid',
      `补丁的基础版本已过期：${patch.target} 的正文与 patch.before 不一致（有人改过它）`,
    );
  }
  if (patch.after.trim() === '') {
    throw new HarnessError('asset.invalid', `补丁把 ${patch.target} 改成了空正文`);
  }
  if (patch.ablate === true) {
    if (asset.kind !== 'skill') {
      throw new HarnessError(
        'asset.invalid',
        `消融只对 skill 合法：${patch.target} 是 ${asset.kind}`,
      );
    }
    if (asset.retired) {
      throw new HarnessError('asset.invalid', `${patch.target} 已经退役，不能再消融`);
    }
    if (patch.after !== patch.before) {
      throw new HarnessError(
        'asset.invalid',
        `消融不改正文：${patch.target} 的 patch.after 必须等于 before`,
      );
    }
    if (patch.settings !== undefined) {
      throw new HarnessError(
        'asset.invalid',
        `消融不改正文也不改策略字段：${patch.target} 的 patch 带了 settings`,
      );
    }
  }

  // 白名单守卫：settings 里的键必须都属于这个资产、值必须合法。任何非法字段 ⇒ 整份拒。
  // 外部提案（手写 JSON）也走这里，没有绕过口。级别用 `MAX_KNOB_LEVEL`：权限在提案
  // 边界判过，写盘路径不该再按本轮 CLI 参数判一次（否则同一条补丁会有两个结论）。
  const settings = patch.settings ?? {};
  const allowed = allowedSettings(asset, MAX_KNOB_LEVEL);
  for (const key of Object.keys(settings)) {
    if (!allowed.includes(key)) {
      throw new HarnessError(
        'asset.invalid',
        `补丁给 ${patch.target} 塞了非白名单字段 "${key}"（只能是 ${allowed.join(' / ')}）—— 整份拒`,
      );
    }
  }

  const nextFingerprint = fingerprint(renderFile(asset.path, patch.after, patchedHead(patch)));
  const withPolicy = applySettings(asset, settings);
  const replaced = patch.ablate === true ? { ...withPolicy, retired: true } : withPolicy;
  const replace = <T extends { name: string; kind: string }>(list: readonly T[]): T[] =>
    list.map((a) =>
      assetKey({ kind: a.kind as 'skill' | 'agent', name: a.name }) === patch.target
        ? ({ ...replaced, body: patch.after, fingerprint: nextFingerprint } as unknown as T)
        : a,
    );

  const skills = replace(assets.skills);
  const agents = replace(assets.agents);
  // 桩是**环境**，不是被补丁改的东西 —— 补丁只换掉一个 skill/agent 的正文与字段，
  // 世界（订单库、库存）必须原样带过去。早先这里漏了 `stubs`，症状是候选侧一律被判
  // 「工程里没有工具桩」：明明 `tools/*.json` 就在，基线也跑得通，只有**验证**这一步
  // 说没有桩，于是每条带 expect_effects 的提案都被拒 —— 而拒绝理由是「去写一个桩」。
  // 真机上跑一轮就撞到（2026-11-30，4 个提案全因此被拒）。
  const stubs = assets.stubs ?? [];
  const next: AssetSet = {
    skills,
    agents,
    ...(assets.stubs !== undefined ? { stubs } : {}),
    fingerprint: setFingerprint(
      skills as readonly { name: string; fingerprint: string }[],
      agents as readonly { name: string; fingerprint: string }[],
      stubs as readonly { name: string; fingerprint: string }[],
    ),
  };
  return next;
}

/**
 * 补丁要写进 frontmatter 头的字段：消融写 `retired: true`，其余走白名单 settings。
 * 验证 / 采纳 / 崩溃恢复三处必须用**同一个**渲染，否则恢复判据会把自己渲染的差异
 * 当成「有人手改」。
 */
export function patchedHead(patch: AssetPatch): Readonly<Record<string, string>> | undefined {
  return patch.ablate === true ? { retired: 'true' } : patch.settings;
}

/**
 * 生成「落盘后的文件内容」：frontmatter 头与正文之间的**空行、结尾换行风格**逐字保留，
 * 默认只替换正文段。
 *
 * `settings`（已校验的白名单字段）有值时，额外覆盖/追加对应的 frontmatter 行 —— 这是
 * RSI 改「策略」而非「措辞」的落盘点。它来自 `parseProposalBody`，到这里已经过了
 * 白名单校验，renderFile 不重复校验（单一职责：渲染，不判定）。
 *
 * 这里踩过一次坑：早先的实现是 `head + '\n' + body + '\n'`，当原文件在 `---` 之后
 * 有空行时，渲染结果会比磁盘少一个字节 —— 于是 `acceptProposal` 的「验证后是否被改动」
 * 校验把**自己**渲染的差异当成了「有人手改」，采纳被误拒。修法不是放宽容差
 * （那会真的漏掉手改），而是让渲染对原排版透明。settings 覆盖也守同一条：只动值那一行，
 * 其余行（含注释、顺序）逐字保留。
 */
export function renderFile(
  path: string,
  body: string,
  settings?: Readonly<Record<string, string>> | undefined,
  removeKeys?: readonly string[] | undefined,
): string {
  const text = readFileSync(path, 'utf8');
  const fm = parseFrontmatter(text, path);
  const lines = text.split(/\r?\n/);
  let head = lines.slice(0, fm.headerLines);

  if (head.length >= 2 && ((settings && Object.keys(settings).length > 0) || removeKeys)) {
    head = applySettingsToHead(head, settings ?? {}, removeKeys ?? []);
  }
  const tail = lines.slice(fm.headerLines);

  // frontmatter 之后的前导空行原样保留
  const firstContent = tail.findIndex((l) => l.trim() !== '');
  const leading = firstContent === -1 ? [] : tail.slice(0, firstContent);
  // 结尾是否带换行（split 会留下空串）—— 保留原风格，不擅自补
  const hadTrailingNewline = tail.length > 0 && tail[tail.length - 1] === '';

  return [...head, ...leading, body.trim(), ...(hadTrailingNewline ? [''] : [])].join('\n');
}

/**
 * 覆盖 frontmatter 头里的白名单字段：已存在的行只换值（保留缩进与行尾注释的位置），
 * 不存在的字段在 `---` 收尾行之前追加。`removeKeys` 里的字段整行删掉（回滚「原来没写」
 * 的字段时用）。head[0] 与末行 `---` 不动。
 */
function applySettingsToHead(
  head: string[],
  settings: Readonly<Record<string, string>>,
  removeKeys: readonly string[],
): string[] {
  const remove = new Set(removeKeys);
  // 先删（倒序遍历，避免删行后索引错位）
  for (let i = head.length - 2; i >= 1; i--) {
    const line = head[i] ?? '';
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    if (remove.has(line.slice(0, colon).trim())) head.splice(i, 1);
  }
  const close = head.length - 1; // 末行是收尾的 '---'
  const out = [...head];
  const seen = new Set<string>();
  for (let i = 1; i < close; i++) {
    const line = out[i] ?? '';
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim();
    if (!(key in settings)) continue;
    const comment = stripTrailingComment(line.slice(colon + 1));
    out[i] = `${line.slice(0, colon)}: ${settings[key]}${comment}`;
    seen.add(key);
  }
  const toAppend = Object.entries(settings)
    .filter(([k]) => !seen.has(k))
    .map(([k, v]) => `${k}: ${v}`);
  if (toAppend.length > 0) out.splice(close, 0, ...toAppend);
  return out;
}

/** 保留行尾注释（' #…'），只去掉值部分 —— 与 frontmatter.ts 的注释口径一致 */
function stripTrailingComment(value: string): string {
  const m = /\s+#.*$/.exec(value);
  return m?.[0] ?? '';
}
