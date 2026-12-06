import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { WorkspacePaths } from '../../config/index.js';
import { loadEvalCases } from '../../evals/case/load.js';
import type { GateResult } from '../../evals/gate/gate.js';
import { parseFrontmatter, scalar } from '../../util/frontmatter.js';

/**
 * 被留出集抓到的用例 → **转成 train 用例**。
 *
 * 这是「用一次就没了」的消耗制唯一一条能把花掉的钱捡回来的路。留出集拒掉一个提案时，
 * 它给出的信息量比一句 lesson 大得多：**这条用例描述的正是提案改坏的那个场景**，
 * 而用例本体（任务、seed、断言）已经在盘上、已经被跑过、判据也已经验证过能区分好坏。
 * 把它留在 holdout 里，它会被消耗掉、永远不再参与判定；把它转进 train，下一轮的
 * 提案就必须同时满足它 —— 而这一步是 **0 次模型调用**。
 *
 * 三条纪律：
 *
 * 1. **只转「抓到了」的那几条**（`regressedCases`），不转整批。没抓到的留出用例
 *    没有任何信息可回流，转了只是把未来的验证能力提前烧掉。
 * 2. **只改 frontmatter 的两个键**（删 `split` / 删 `phase`），正文一个字不动。
 *    正文是任务原文，动它等于换了一条用例 —— 那就不是「回流」，是新写一条。
 * 3. **认不准就不动**。`variants` 展开出来的用例名与文件里的 `name` 不同（一条模板
 *    × N 行），改它会把同一族的其它行一起改掉；这种情况返回原因、跳过。
 *
 * 为什么自动做而不是打一行提示让人手动做：真机上的失败模式是「提示了也没人做」——
 * 留出集连续两轮拒同一族提案，两轮之间没有人去补用例。而这一步的代价是一次
 * 文本改写、可被 git diff 复核，收益是下一轮直接多一条判据。
 */
export interface PromotedCase {
  readonly name: string;
  readonly path: string;
}

export interface PromoteResult {
  readonly promoted: readonly PromotedCase[];
  /** 认出来但不能安全改的（`variants` 模板 / 找不到文件），带原因 */
  readonly skipped: readonly string[];
}

/**
 * `names` 是留出集门点名的 `regressedCases` —— 由调用方从门的结论里取，
 * 不在这里重算一遍「哪条算抓到了」（两处判法迟早分叉）。
 */
export function promoteHoldoutCases(
  config: WorkspacePaths,
  names: readonly string[],
  opts: { readonly write?: boolean } = {},
): PromoteResult {
  if (names.length === 0) return { promoted: [], skipped: [] };
  const byName = new Map(loadEvalCases(config.evalsDir).map((c) => [c.name, c.path]));
  const promoted: PromotedCase[] = [];
  const skipped: string[] = [];
  for (const name of names) {
    const path = byName.get(name);
    if (path === undefined) {
      skipped.push(`${name}（evals/ 下找不到这个用例）`);
      continue;
    }
    const text = readFileSync(path, 'utf8');
    const next = demote(text, name, path);
    if (typeof next === 'string') {
      // `write: false` = dry-run：算出「本会改什么」，但一个字都不落盘
      if (opts.write !== false) writeFileSync(path, next, 'utf8');
      promoted.push({ name, path });
      continue;
    }
    skipped.push(`${name}（${next.reason}）`);
  }
  return { promoted, skipped };
}

/**
 * 删掉 frontmatter 里的 `split` 与 `phase`，其余原样（含正文前后的空行）。
 *
 * 返回字符串 = 改好的全文；返回 `{reason}` = 认不准，不动。
 */
function demote(text: string, name: string, path: string): string | { reason: string } {
  const lines = text.split(/\r?\n/);
  let fm: ReturnType<typeof parseFrontmatter>;
  try {
    fm = parseFrontmatter(text, path);
  } catch (e) {
    return { reason: e instanceof Error ? e.message : String(e) };
  }
  if (fm.headerLines === 0) return { reason: '文件没有 frontmatter' };
  const declared = scalar(fm, 'name', path) ?? basename(path).replace(/\.md$/, '');
  if (declared !== name) {
    // `variants` 展开后的名字是 `模板名#主键`：改文件会把同族的其它行一起转成 train
    return { reason: `文件声明的用例名是 "${declared}"，与 "${name}" 不一致（variants 展开）` };
  }
  // `headerLines = 收尾分隔符的下标 + 1`，所以 [1, headerLines-1) 正好是键值区
  const head = lines.slice(1, fm.headerLines - 1);
  const kept = head.filter((line) => !/^\s*(split|phase)\s*:/.test(line));
  if (kept.length === head.length) return { reason: '已经不是 holdout（split / phase 都不在）' };
  // 正文按行号取，不用 `fm.body`：后者会吃掉开头那个空行，来回转几次就把文件格式改没了
  return `---\n${kept.join('\n')}\n---\n${lines.slice(fm.headerLines).join('\n')}`;
}

/**
 * 把回流的结论写进门理由。
 *
 * 写进 `reason` 而不是只打一行 stdout：这条结论会进账本、进 `rsi status`、进下一轮报告，
 * 而「这一批用掉之后变成了什么」正是事后回查时唯一有用的那句话。
 *
 * 两个调用方共用（自动路径的 `holdout-stage.ts`、手工 `rsi accept --from`）：各写一份
 * 的话迟早分叉，一处说「已把这 N 条转成 train」而另一处不说，同一件事就有两种记录。
 */
export function withPromotion(g: GateResult, p: PromoteResult, dryRun: boolean): GateResult {
  const promoted = p.promoted.map((c) => c.name);
  const skipped = p.skipped;
  const parts: string[] = [];
  if (promoted.length > 0) {
    parts.push(
      dryRun
        ? `本会把这 ${promoted.length} 条从留出集转成 train（${promoted.join('、')}），--dry-run 未改写`
        : `已把这 ${promoted.length} 条从留出集转成 train（${promoted.join('、')}）：` +
            '这条改动在它们上面不再被放行，下一轮提案必须同时满足',
    );
  }
  if (skipped.length > 0) parts.push(`未转：${skipped.join('、')}`);
  return parts.length === 0 ? g : { ...g, reason: `${g.reason}｜${parts.join('；')}` };
}
