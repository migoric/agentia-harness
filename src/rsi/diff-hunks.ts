/**
 * 逐行 diff 的**最小可用版** —— 只为一件事：把「这次成功改动改了什么」压成几行。
 *
 * 为什么不用完整 unified diff：它带 `@@ -12,7 +12,9 @@` 这类行号头，而这段文本的读者
 * 是提案模型 —— 行号对它没有意义，只会挤占上下文。我们要的是「旧写法 → 新写法」。
 *
 * 为什么自己写而不是引依赖：本仓的运行时依赖是 0（这条在 `AGENTS.md` 里），而这里
 * 要的只是 LCS 的骨架。正文最长不过几百行，O(n·m) 的表完全够用。
 */

export interface HunkOptions {
  /** 改动行前后各留几行上下文（0 = 只看改动行本身） */
  readonly context?: number;
  /** 最多输出多少行（超了就截断并说明还有多少） */
  readonly maxLines?: number;
}

/**
 * 把 before/after 压成「改动片段」。
 *
 * 输出形如：
 * ```
 * 统一编号由用户提供
 * - 缺字段时自己编一个
 * + 缺字段时说「查不到」，不要编
 * ```
 * `…` 表示两段改动之间跳过了未变的行。没有改动时返回空串（调用方据此不渲染那一节）。
 */
export function changeHunks(before: string, after: string, opts: HunkOptions = {}): string {
  const context = opts.context ?? 1;
  const maxLines = opts.maxLines ?? 24;
  const a = linesOf(before);
  const b = linesOf(after);
  const ops = diffLines(a, b);
  const changed = ops.flatMap((op, i) => (op.kind === 'same' ? [] : [i]));
  if (changed.length === 0) return '';
  // 把改动位置扩成「改动 ± context」的区间，相邻/重叠的合并
  const spans: { start: number; end: number }[] = [];
  for (const i of changed) {
    const start = Math.max(0, i - context);
    const end = Math.min(ops.length - 1, i + context);
    const last = spans[spans.length - 1];
    if (last !== undefined && start <= last.end + 1) last.end = Math.max(last.end, end);
    else spans.push({ start, end });
  }
  const out: string[] = [];
  for (const [n, span] of spans.entries()) {
    if (n > 0) out.push('…');
    for (let i = span.start; i <= span.end; i++) {
      const op = ops[i];
      if (op === undefined) continue;
      out.push(
        op.kind === 'same' ? `  ${op.text}` : op.kind === 'del' ? `- ${op.text}` : `+ ${op.text}`,
      );
    }
  }
  if (out.length <= maxLines) return out.join('\n');
  const kept = out.slice(0, maxLines);
  return [...kept, `…（还有 ${out.length - maxLines} 行改动，已截断）`].join('\n');
}

function linesOf(text: string): string[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  // 末尾换行不算一行：否则每份正文都会多出一个「空的最后一行」参与比较
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

type Op = { readonly kind: 'same' | 'del' | 'ins'; readonly text: string };

/**
 * 行级 LCS。相同行按顺序一对一对上，剩下的就是删除与插入。
 *
 * 刻意不做「相似行配对」（把「几乎一样的一行」当成一处改写）：那需要第二个相似度阈值，
 * 而这段文本只用来给模型看「改法长什么样」—— 多出一条 `-`/`+` 不比少一条更糟。
 */
function diffLines(a: readonly string[], b: readonly string[]): Op[] {
  const n = a.length;
  const m = b.length;
  // dp[i][j] = a[i..] 与 b[j..] 的 LCS 长度
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    const row = dp[i];
    const next = dp[i + 1];
    if (row === undefined || next === undefined) continue;
    for (let j = m - 1; j >= 0; j--) {
      row[j] = a[i] === b[j] ? (next[j + 1] ?? 0) + 1 : Math.max(next[j] ?? 0, row[j + 1] ?? 0);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: 'same', text: a[i] ?? '' });
      i++;
      j++;
      continue;
    }
    const down = dp[i + 1]?.[j] ?? 0;
    const right = dp[i]?.[j + 1] ?? 0;
    // 先删后插：让人读到「原来是什么、现在是什么」，顺序反过来读起来像凭空多了一段
    if (down >= right) {
      ops.push({ kind: 'del', text: a[i] ?? '' });
      i++;
    } else {
      ops.push({ kind: 'ins', text: b[j] ?? '' });
      j++;
    }
  }
  for (; i < n; i++) ops.push({ kind: 'del', text: a[i] ?? '' });
  for (; j < m; j++) ops.push({ kind: 'ins', text: b[j] ?? '' });
  return ops;
}
