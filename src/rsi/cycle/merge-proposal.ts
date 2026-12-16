/**
 * 候选合并：把同一份资产上**改动行互不重叠**的两条候选合成一条新候选。
 *
 * 为什么只合并同目标：L1 补丁是「整份正文替换」（`AssetPatch.before/after`），
 * 跨目标合并会产出多靶补丁 —— 而验证、采纳、回滚、账本的整条链路都按「一条补丁
 * 一个目标」写的。同目标合并在不改变任何落盘形状的前提下，回答一个真问题：
 * 「两个模式各自提出的互补改法（一个修措辞、一个补规则），合起来是不是比单独
 * 任何一条都强？」合出来的是**一条普通提案**，照常过验证、照常被 Pareto 选。
 *
 * 合并是**保守**的：
 * - 3 行以上文本按行做 LCS diff，得到「基线行区间 → 替换行」的改动块；
 * - 两块在基线坐标里重叠（含同点插入）就拒绝，理由写明冲突行区间 ——
 *   猜「都保留」会产出谁也没验证过的正文；
 * - 正文太大（LCS 表超过上限）直接拒绝，不赌内存；
 * - frontmatter 白名单字段两边都改同一个键且取值不同 → 拒绝；只一边改就带上。
 *
 * 拒绝是正常结果（返回 `{ ok: false, reason }`），不是异常：调用方把它记进
 * 本轮搜索读数，报告上能看到「试合并了、冲突在哪」。
 */
import type { AssetPatch, Proposal } from '../types.js';

export type MergeResult =
  | { readonly ok: true; readonly proposal: Proposal }
  | { readonly ok: false; readonly reason: string };

interface Hunk {
  /** 基线行区间 `[start, end)`；插入时 `start === end` */
  readonly start: number;
  readonly end: number;
  readonly lines: readonly string[];
}

const MAX_CELLS = 4_000_000;

/** 文本按 `\n` 切行（保留尾随换行产生的空行，拼回时逐字还原） */
export function splitLines(text: string): string[] {
  return text.split('\n');
}

/** 基线 → 改动后的改动块（按基线坐标升序） */
export function diffHunks(base: readonly string[], next: readonly string[]): Hunk[] | undefined {
  const m = base.length;
  const n = next.length;
  if ((m + 1) * (n + 1) > MAX_CELLS) return undefined;
  // LCS 长度表（自底向上），再正向走一遍生成操作序列
  const w = n + 1;
  const table = new Int32Array((m + 1) * w);
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      table[i * w + j] =
        base[i] === next[j]
          ? (table[(i + 1) * w + j + 1] ?? 0) + 1
          : Math.max(table[(i + 1) * w + j] ?? 0, table[i * w + j + 1] ?? 0);
    }
  }
  const hunks: Hunk[] = [];
  let i = 0;
  let j = 0;
  while (i < m || j < n) {
    if (i < m && j < n && base[i] === next[j]) {
      i++;
      j++;
      continue;
    }
    const start = i;
    const lines: string[] = [];
    while (i < m || j < n) {
      if (i < m && j < n && base[i] === next[j]) break;
      const down = i < m ? (table[(i + 1) * w + j] ?? 0) : -1;
      const right = j < n ? (table[i * w + j + 1] ?? 0) : -1;
      if (j >= n || (i < m && down >= right)) {
        i++;
      } else {
        const line = next[j];
        if (line !== undefined) lines.push(line);
        j++;
      }
    }
    hunks.push({ start, end: i, lines });
  }
  return hunks;
}

function rangesConflict(a: Hunk, b: Hunk): boolean {
  const aInsert = a.start === a.end;
  const bInsert = b.start === b.end;
  if (aInsert && bInsert) return a.start === b.start;
  if (aInsert) return a.start >= b.start && a.start <= b.end;
  if (bInsert) return b.start >= a.start && b.start <= a.end;
  return a.start < b.end && b.start < a.end;
}

function describe(h: Hunk): string {
  return h.start === h.end ? `第 ${h.start + 1} 行前插入` : `第 ${h.start + 1}–${h.end} 行`;
}

/** 两路文本改动做保守三路合并：改动块不重叠才合并，否则给出冲突区间 */
export function mergeBodies(
  base: string,
  a: string,
  b: string,
): { readonly ok: true; readonly body: string } | { readonly ok: false; readonly reason: string } {
  const baseLines = splitLines(base);
  const ha = diffHunks(baseLines, splitLines(a));
  const hb = diffHunks(baseLines, splitLines(b));
  if (ha === undefined || hb === undefined) {
    return { ok: false, reason: '正文太大，放弃自动合并（LCS 表超过上限）' };
  }
  for (const x of ha) {
    for (const y of hb) {
      if (rangesConflict(x, y)) {
        return {
          ok: false,
          reason: `两条候选都改了同一处（${describe(x)} 与 ${describe(y)}）—— 改动重叠，不猜`,
        };
      }
    }
  }
  const all = [...ha, ...hb].sort((x, y) => y.start - x.start || y.end - x.end);
  const out = [...baseLines];
  for (const h of all) {
    out.splice(h.start, h.end - h.start, ...h.lines);
  }
  return { ok: true, body: out.join('\n') };
}

/** frontmatter 白名单字段取并集；同键不同值 → 冲突 */
function mergeSettings(
  a: AssetPatch['settings'],
  b: AssetPatch['settings'],
):
  | { readonly ok: true; readonly settings?: Record<string, string> }
  | { readonly ok: false; readonly reason: string } {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(a ?? {})) out[k] = v;
  for (const [k, v] of Object.entries(b ?? {})) {
    const prev = out[k];
    if (prev !== undefined && prev !== v) {
      return { ok: false, reason: `两条候选给字段 ${k} 写了不同的值（${prev} / ${v}）` };
    }
    out[k] = v;
  }
  return Object.keys(out).length === 0 ? { ok: true } : { ok: true, settings: out };
}

/** 把两条同目标候选合成一条新提案；不同目标 / 基础版本不同 / 重叠 / 冲突都拒绝 */
export function mergeProposals(a: Proposal, b: Proposal): MergeResult {
  if (a.patch.ablate === true || b.patch.ablate === true) {
    return { ok: false, reason: '消融提案是整份退役，不参与合并' };
  }
  if (a.patch.target !== b.patch.target) {
    return {
      ok: false,
      reason: `目标不同（${a.patch.target} / ${b.patch.target}）—— 只合并同一份资产上的互补改动`,
    };
  }
  if (a.patch.before !== b.patch.before) {
    return { ok: false, reason: `${a.patch.target} 的基线正文不同 —— 两条候选不是基于同一版写的` };
  }
  const merged = mergeBodies(a.patch.before, a.patch.after, b.patch.after);
  if (!merged.ok) return merged;
  if (merged.body.trim() === '') {
    return { ok: false, reason: '合并后的正文是空的' };
  }
  const settings = mergeSettings(a.patch.settings, b.patch.settings);
  if (!settings.ok) return settings;
  const proposal: Proposal = {
    id: `${a.id}-m`,
    modeId: 'merge',
    kind: a.kind,
    rationale: `合并候选 ${a.id} + ${b.id}（同目标 ${a.patch.target}，改动行不重叠）`,
    patch: {
      target: a.patch.target,
      before: a.patch.before,
      after: merged.body,
      ...(settings.settings !== undefined ? { settings: settings.settings } : {}),
    },
    ...(a.expectMenuChange === true || b.expectMenuChange === true
      ? { expectMenuChange: true as const }
      : {}),
    layer: 'L1',
  };
  return { ok: true, proposal };
}
