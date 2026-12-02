/**
 * `rsi.protect` 的判定 —— 哪些资产「由人维护，RSI 不许动」。
 *
 * 为什么这是一份配置而不是文档里的一句话：提案器只看得到资产集，它的输出是
 * 「这份正文改一改会更好」。它没有、也不该有「这句是给客户看的承诺」这个概念。
 * 所以边界必须落在**提案边界**上：命中就在花钱验证之前拒掉，理由进轮次记录。
 *
 * 两种写法都收，因为配置是人写的，两种都有人写：
 * - `agents/main.md`：相对工程根的路径（`./` 前缀、`\` 分隔都容忍）；
 * - `agent:main` / `skill:policy_faq`：目标名（与记录、日志里的写法一致）。
 *
 * 匹配只做**字面比对**，不做前缀/通配：`skills/` 想表达「整个目录」时要写清楚，
 * 而 `skill:policy_*` 这种模式会让「保护了什么」变成一件要推理的事 ——
 * 授权边界必须一眼能核对。
 */

import { relative } from 'node:path';
import type { AssetSet } from '../../assets/types.js';
import type { HarnessConfig } from '../../config/index.js';

export interface ProtectInput {
  /** 目标名，如 `skill:policy_faq` */
  readonly target: string;
  /** 资产源文件绝对路径（用来与路径写法比对） */
  readonly file: string;
}

/** 路径写法归一：去 `./`、反斜杠转正斜杠、去尾随空白 —— 其余逐字比对 */
function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

/**
 * 一条 `protect` 是否命中。导出它是为了让单测能只测判定，
 * 不必为了「通配符不该生效」这类规则跑一轮 RSI。
 */
export function matchesProtect(pattern: string, input: ProtectInput, root: string): boolean {
  const raw = pattern.trim();
  if (raw === '') return false;
  if (raw.includes(':')) return raw === input.target;
  const rel = normalizePath(relative(root, input.file));
  return normalizePath(raw) === rel;
}

/**
 * 这个目标为什么不能被改（`undefined` = 可以改）。
 *
 * 返回的是**给记录用的完整句子**，不是布尔：轮次记录里要能读到「被跳过」，
 * 而不是少了一条提案（后者与「模型没提出来」长得一样）。
 */
export function protectedReason(
  config: HarnessConfig,
  assets: AssetSet,
  target: string,
): string | undefined {
  const patterns = config.rsiProtect;
  if (patterns.length === 0) return undefined;
  const file = fileOfTarget(assets, target);
  if (file === undefined) return undefined;
  const hit = patterns.find((p) => matchesProtect(p, { target, file }, config.root));
  if (hit === undefined) return undefined;
  return `目标 ${target} 在 rsi.protect 里（"${hit}"）—— 这份资产由人维护，RSI 不改`;
}

/**
 * 把一批提案按授权边界分成「能改」与「被拦」—— 顺序保持原样。
 *
 * 拦下的每一条都带完整理由（`protectedReason`），因为轮次记录里必须能读出
 * 「提了但被拦」，而不是少了一条提案（后者与「模型没提出来」长得一样）。
 *
 * 泛型只要求有 `patch.target`：备用目标与消融提案也是同一形状，三个入口
 * （初始提案 / 换目标重试 / 消融）用同一段过滤，才不会有一条绕过保护。
 */
export function partitionProtected<T extends { readonly patch: { readonly target: string } }>(
  config: HarnessConfig,
  assets: AssetSet,
  proposals: readonly T[],
): { allowed: T[]; blocked: { proposal: T; reason: string }[] } {
  const allowed: T[] = [];
  const blocked: { proposal: T; reason: string }[] = [];
  for (const proposal of proposals) {
    const why = protectedReason(config, assets, proposal.patch.target);
    if (why === undefined) allowed.push(proposal);
    else blocked.push({ proposal, reason: why });
  }
  return { allowed, blocked };
}

/** 目标 → 源文件。找不到时返回 undefined：由下游按「未知目标」处理，不在这里猜 */
export function fileOfTarget(assets: AssetSet, target: string): string | undefined {
  const [kind, name] = splitTarget(target);
  if (name === undefined) return undefined;
  if (kind === 'skill') return assets.skills.find((s) => s.name === name)?.path;
  if (kind === 'agent') return assets.agents.find((a) => a.name === name)?.path;
  return undefined;
}

export function splitTarget(target: string): [string, string | undefined] {
  const i = target.indexOf(':');
  if (i < 0) return ['', undefined];
  return [target.slice(0, i), target.slice(i + 1)];
}
