import { dirname, resolve } from 'node:path';
import { HarnessError } from '../../errors.js';
import type { Assignment } from '../../util/kv.js';
import type { EvalCase, EvalExpect } from '../types.js';

/**
 * 参数化用例 —— 一条模板 × N 行数据 = N 条用例。
 *
 * 存在的理由：业务场景天然是「同一个任务、二十组数据」（二十个订单、三种商品、
 * 五个租户）。没有参数化时只能复制二十个 Markdown 文件，而它们除了几个字之外
 * 完全一样 —— 于是改一处判定标准要改二十遍，漏一处就是一个永远通过的死用例，
 * 而那种用例对 RSI 是负资产。
 *
 * 三条刻意的设计：
 *
 * 1. **展开发生在加载期**，对下游（报告、门、RSI）完全透明：它们看到的仍是一批
 *    独立的用例。让下游感知「模板」这个概念，等于让每一处统计都要判断
 *    「这条算一条还是算二十条」—— 而那个判断注定会有一处写错。
 * 2. **名字带数据主键**（`refund[42]`）：失败时报告里直接能看出是哪一行挂了，
 *    不用再去 CSV 里数行。
 * 3. **只替换字符串**。数字上限（`expect_max_tokens`）不参与 —— 参数化的是
 *    「哪一单」，不是「允许多花多少」。
 */
export interface VariantRow {
  readonly key: string;
  readonly cells: Readonly<Record<string, string>>;
}

/** 展开一条用例；没有 `variants` 时原样返回一条 */
export function expandVariants(c: EvalCase, readText: (path: string) => string): EvalCase[] {
  if (c.variants === undefined) {
    checkNoPlaceholder(c);
    return [c];
  }
  const csvPath = resolve(dirname(c.path), c.variants);
  const rows = parseCsv(readText(csvPath), `${c.path}: variants=${c.variants}`);
  return expandRows(c, rows, `variants 指向的 ${c.variants}`);
}

/**
 * 把「模板 × 行」展开成独立用例 —— `variants` 与 `dataset` 两条数据源共用这一份展开/报错。
 *
 * `source` 只进报错文案与占位符缺失提示（`variants 指向的 x.csv` / `dataset "y" 的
 * rows.csv`），展开语义完全相同：名字带主键、路径带 `#key`、`template` 记模板身份。
 */
export function expandRows(c: EvalCase, rows: readonly VariantRow[], source: string): EvalCase[] {
  if (rows.length === 0) {
    throw new HarnessError(
      'eval.invalid',
      `${c.path}: ${source} 里只有表头没有数据行 —— 这条用例展开后一条都不剩`,
    );
  }
  const seen = new Set<string>();
  return rows.map((row) => {
    if (seen.has(row.key)) {
      throw new HarnessError(
        'eval.invalid',
        `${c.path}: 第一列的值 "${row.key}" 在 ${source} 里重复 —— 展开后会变成两条同名用例`,
      );
    }
    seen.add(row.key);
    return substitute(c, row, source);
  });
}

/**
 * 没有 `variants` / `dataset` 却写了占位符 ⇒ 报错。
 *
 * 这是最容易静默的一种写法：`expect_contains: 订单 {{orderId}}` 在没展开时是一句
 * 字面量断言，它永远失败（正文里不会出现双花括号），而人只会以为「模型又没答对」。
 */
export function checkNoPlaceholder(c: EvalCase): void {
  const hit = firstPlaceholder(c);
  if (hit !== undefined) {
    throw new HarnessError(
      'eval.invalid',
      `${c.path}: 出现了占位符 "${hit}" 但没有写 variants 或 dataset —— ` +
        '它会被当成字面量去匹配，于是这条用例永远失败。要么删掉占位符，要么加 variants: <csv>',
    );
  }
}

function firstPlaceholder(c: EvalCase): string | undefined {
  const texts = [
    c.task,
    ...(c.followUps ?? []),
    ...(c.expect.contains ?? []),
    ...(c.expect.notContains ?? []),
    // 正则与入参也要查：`expect_matches: 订单 {{id}}` 同样会变成一句永远不匹配的字面量
    ...(c.expect.matches === undefined ? [] : [c.expect.matches]),
    ...(c.expect.toolArgs ?? []).map((a) => a.substring),
  ];
  for (const t of texts) {
    const m = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/.exec(t);
    if (m !== null) return m[0];
  }
  return undefined;
}

function substitute(c: EvalCase, row: VariantRow, source: string): EvalCase {
  const fill = (s: string): string =>
    s.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_m, name: string) => {
      const v = row.cells[name];
      if (v === undefined) {
        throw new HarnessError(
          'eval.invalid',
          `${c.path}: 占位符 "{{${name}}}" 在 ${source} 的列里不存在（列有：${Object.keys(row.cells).join(', ')}）`,
        );
      }
      return v;
    });
  const expect: EvalExpect = {
    ...c.expect,
    ...(c.expect.contains === undefined ? {} : { contains: c.expect.contains.map(fill) }),
    ...(c.expect.notContains === undefined ? {} : { notContains: c.expect.notContains.map(fill) }),
    ...(c.expect.matches === undefined ? {} : { matches: fill(c.expect.matches) }),
    ...(c.expect.toolArgs === undefined
      ? {}
      : {
          toolArgs: c.expect.toolArgs.map((a) => ({ tool: a.tool, substring: fill(a.substring) })),
        }),
    ...(c.expect.effects === undefined
      ? {}
      : { effects: c.expect.effects.map((e) => fillAssign(e, fill)) }),
  };
  return {
    ...c,
    name: `${c.name}[${row.key}]`,
    // 路径带主键：报错定位要能指回「是哪一行」，否则 20 条用例报同一个文件同一行
    path: `${c.path}#${row.key}`,
    // 模板身份：下游一律不看它（透明），只有起草器需要 —— 断言要写回模板而不是某一行。
    // dataset 模板带上数据集名，起草时能照写 `dataset: <name>` 而不是拷一份 CSV 路径
    template: {
      name: c.name,
      path: c.path,
      key: row.key,
      ...(c.dataset !== undefined ? { dataset: c.dataset } : {}),
    },
    task: fill(c.task),
    ...(c.followUps === undefined ? {} : { followUps: c.followUps.map(fill) }),
    ...(c.seed === undefined ? {} : { seed: c.seed.map((a) => fillAssign(a, fill)) }),
    expect,
  };
}

function fillAssign(a: Assignment, fill: (s: string) => string): Assignment {
  // 值也要替换：`orders.{{id}}.status=refunded` 里路径与值都可能带参数
  const path = fill(a.path);
  return {
    path,
    value: typeof a.value === 'string' ? fill(a.value) : a.value,
  };
}

/**
 * 一个刻意做小的 CSV 解析器（不引依赖）。
 *
 * 支持：逗号分隔、双引号包裹（内含逗号/换行）、`""` 转义成 `"`、CRLF、首尾空白。
 * 不支持：注释、转义字符、类型推断（所有值都是字符串 —— 本文件只做文本替换，
 * 数字该在 `expect_effects` 里由 `parseValue` 解析）。
 *
 * 第一列是**主键**（进用例名）。空表头 / 重复表头 / 行列数不一致一律报错：
 * 三者都会让「第 3 列到底是什么」变得不可知，而替换是按下标走的。
 */
export function parseCsv(text: string, label: string): VariantRow[] {
  const records = splitRecords(text);
  if (records.length === 0) {
    throw new HarnessError('eval.invalid', `${label}: 文件是空的（至少要一行表头）`);
  }
  const [header = [], ...body] = records;
  const cols = header.map((h) => h.trim());
  if (cols.some((c) => c === '')) {
    throw new HarnessError('eval.invalid', `${label}: 表头里有空列名`);
  }
  const dup = cols.find((c, i) => cols.indexOf(c) !== i);
  if (dup !== undefined) {
    throw new HarnessError('eval.invalid', `${label}: 表头里列名 "${dup}" 重复`);
  }
  return body
    .filter((r) => r.some((cell) => cell.trim() !== ''))
    .map((r, i) => {
      if (r.length !== cols.length) {
        throw new HarnessError(
          'eval.invalid',
          `${label}: 第 ${i + 2} 行有 ${r.length} 列，表头是 ${cols.length} 列`,
        );
      }
      const cells: Record<string, string> = {};
      cols.forEach((col, j) => {
        cells[col] = (r[j] ?? '').trim();
      });
      // 主键取第一列：用例名与失败定位都靠它，空值会让两条用例长成同一个名字
      const key = (r[0] ?? '').trim();
      if (key === '') {
        throw new HarnessError(
          'eval.invalid',
          `${label}: 第 ${i + 2} 行的第一列是空的（它要做用例名）`,
        );
      }
      return { key, cells };
    });
}

/** 按「引号内不切」把整份文本切成记录 */
function splitRecords(text: string): string[][] {
  const out: string[][] = [];
  let record: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell.trim() === '') {
      quoted = true;
      cell = '';
      continue;
    }
    if (ch === ',') {
      record.push(cell);
      cell = '';
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      record.push(cell);
      out.push(record);
      record = [];
      cell = '';
      continue;
    }
    cell += ch;
  }
  if (cell !== '' || record.length > 0) {
    record.push(cell);
    out.push(record);
  }
  return out.filter((r) => r.some((c) => c.trim() !== ''));
}
