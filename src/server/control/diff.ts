/** 行级差异（预览用）：LCS，输出每行 op（' ' / '+' / '-'）。超过上限退回整段替换，避免 O(n²) 内存 */
export interface DiffLine {
  readonly op: ' ' | '+' | '-';
  readonly text: string;
}

export interface LineDiff {
  readonly changed: boolean;
  readonly added: number;
  readonly removed: number;
  readonly lines: readonly DiffLine[];
}

const MAX_LINES = 2000;

export function lineDiff(before: string, after: string): LineDiff {
  const a = before === '' ? [] : before.replace(/\n$/, '').split('\n');
  const b = after === '' ? [] : after.replace(/\n$/, '').split('\n');
  if (a.length > MAX_LINES || b.length > MAX_LINES) {
    const lines: DiffLine[] = [
      ...a.map((text) => ({ op: '-' as const, text })),
      ...b.map((text) => ({ op: '+' as const, text })),
    ];
    return { changed: before !== after, added: b.length, removed: a.length, lines };
  }
  const n = a.length;
  const m = b.length;
  // dp[i][j] = a[i..] 与 b[j..] 的 LCS 长度（扁平数组，避免一堆小数组）
  const dp = new Int32Array((n + 1) * (m + 1));
  const at = (i: number, j: number): number => dp[i * (m + 1) + j] ?? 0;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * (m + 1) + j] =
        a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  let added = 0;
  let removed = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      lines.push({ op: ' ', text: a[i] ?? '' });
      i += 1;
      j += 1;
    } else if (at(i + 1, j) >= at(i, j + 1)) {
      lines.push({ op: '-', text: a[i] ?? '' });
      removed += 1;
      i += 1;
    } else {
      lines.push({ op: '+', text: b[j] ?? '' });
      added += 1;
      j += 1;
    }
  }
  while (i < n) {
    lines.push({ op: '-', text: a[i] ?? '' });
    removed += 1;
    i += 1;
  }
  while (j < m) {
    lines.push({ op: '+', text: b[j] ?? '' });
    added += 1;
    j += 1;
  }
  return { changed: before !== after, added, removed, lines };
}
