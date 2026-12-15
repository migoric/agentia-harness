/**
 * 客户端纯函数：读数格式化、两个通过率口径、行级 diff。
 *
 * 这一层不碰 DOM，也不依赖 Preact —— 报表里的数字怎么解释（采样级 vs 用例级）
 * 是业务口径，放在视图里会让同一个数在不同页面长得不一样。
 */

export function pct(v: unknown): string {
  return typeof v === 'number' && Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : '—';
}

export function money(v: number | null | undefined): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '未知';
  return `$${v.toFixed(4)}`;
}

export function tok(v: unknown): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  const sign = v < 0 ? '-' : '';
  const n = Math.abs(v);
  if (n >= 1_000_000) return `${sign}${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1000) return `${sign}${(n / 1000).toFixed(1)}k`;
  return `${sign}${String(n)}`;
}

export function bytes(v: unknown): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  if (v >= 1_073_741_824) return `${(v / 1_073_741_824).toFixed(2)} GB`;
  if (v >= 1_048_576) return `${(v / 1_048_576).toFixed(1)} MB`;
  if (v >= 1024) return `${(v / 1024).toFixed(0)} KB`;
  return `${v} B`;
}

export function when(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const p = (n: number): string => (n < 10 ? `0${n}` : String(n));
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function ago(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 5) return '刚刚';
  if (s < 60) return `${s} 秒前`;
  if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
  if (s < 86_400) return `${Math.round(s / 3600)} 小时前`;
  return `${Math.round(s / 86_400)} 天前`;
}

export interface RateLike {
  readonly total: number;
  readonly passed: number;
  readonly passRate: number;
  readonly cases?: readonly {
    readonly passed: boolean;
    readonly samples?: number;
    readonly passedSamples?: number;
  }[];
}

/**
 * 报告里有两个都叫「通过」的数，分母不同：
 * - passed / total 是用例级（过半样本通过才算这条过）；
 * - passRate 是采样级微平均，分子分母都是样本次数。
 * 两者不相等就说明有采样进了分母，不能并排拼成「13 / 16 · 75.0%」。
 */
export function sampledRun(r: RateLike | null | undefined): boolean {
  if (!r || !(r.total > 0)) return false;
  return Math.abs(r.passRate * r.total - r.passed) > 0.5;
}

export function passLabel(r: RateLike): string {
  return sampledRun(r) ? `${r.total} 条用例 · 率按采样次数算` : `${r.passed} / ${r.total} 条用例`;
}

export function passLine(r: RateLike): string {
  return sampledRun(r)
    ? `${r.total} 条用例 · ${pct(r.passRate)}（按采样次数算）`
    : `${r.passed} / ${r.total} 条通过 · ${pct(r.passRate)}`;
}

/** 明细在手时给精确的样本级分子分母；老报告没写 passedSamples 就退回用例级 */
export function passFit(r: RateLike): string {
  let total = 0;
  let passed = 0;
  let any = false;
  let complete = true;
  for (const c of r.cases ?? []) {
    const n = c.samples ?? 1;
    if (n > 1) any = true;
    total += n;
    if (c.passedSamples === undefined) {
      if (n > 1) complete = false;
      passed += c.passed ? 1 : 0;
    } else {
      passed += c.passedSamples;
    }
  }
  return any && complete
    ? `${passed} / ${total} 次通过 · ${r.total} 条用例`
    : `${r.passed} / ${r.total} 条用例`;
}

export interface DiffLine {
  readonly t: 'add' | 'del' | 'ctx';
  readonly s: string;
}

/** 行级 LCS；超过 400 行退化成整段替换，避免 O(n*m) 把页面卡住 */
export function lineDiff(
  before: string | null | undefined,
  after: string | null | undefined,
): DiffLine[] {
  const a = String(before ?? '').split('\n');
  const b = String(after ?? '').split('\n');
  if (a.length > 400 || b.length > 400) {
    return [
      ...a.map((s): DiffLine => ({ t: 'del', s })),
      ...b.map((s): DiffLine => ({ t: 'add', s })),
    ];
  }
  const dp: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i--) {
    const row = dp[i];
    const next = dp[i + 1];
    if (!row || !next) continue;
    for (let j = b.length - 1; j >= 0; j--) {
      const below = next[j] ?? 0;
      const diagonal = next[j + 1] ?? 0;
      const right = row[j + 1] ?? 0;
      row[j] = a[i] === b[j] ? diagonal + 1 : Math.max(below, right);
    }
  }
  const out: DiffLine[] = [];
  let x = 0;
  let y = 0;
  while (x < a.length && y < b.length) {
    if (a[x] === b[y]) {
      out.push({ t: 'ctx', s: a[x] ?? '' });
      x++;
      y++;
    } else if ((dp[x + 1]?.[y] ?? 0) >= (dp[x]?.[y + 1] ?? 0)) {
      out.push({ t: 'del', s: a[x] ?? '' });
      x++;
    } else {
      out.push({ t: 'add', s: b[y] ?? '' });
      y++;
    }
  }
  while (x < a.length) out.push({ t: 'del', s: a[x++] ?? '' });
  while (y < b.length) out.push({ t: 'add', s: b[y++] ?? '' });
  return out;
}
