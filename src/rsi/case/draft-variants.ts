import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { HarnessError } from '../../errors.js';
import { datasetsDirForCase, loadDataset } from '../../evals/case/dataset.js';
import { parseCsv, type VariantRow } from '../../evals/case/variants.js';
import type { EvalCase } from '../../evals/types.js';

/**
 * 参数化模板的起草 —— 「这条断言对**每一行数据**都成立吗」。
 *
 * 起草一个 `variants` 模板与起草一条普通用例是两件事：
 *
 * 1. **改的是模板，不是行**。展开后的行（`refund[42]`）没有自己的文件，断言写回去只能
 *    落在模板的 frontmatter 里，于是它对二十组数据同时生效。
 * 2. **判别力只在出事的那一行上验**，但**通过必须在所有行上验**。前者是「这条断言
 *    真的分开了修前修后」，后者是「它没有把别的数据行写死」。
 * 3. 因此有一条普通用例没有的失败方式：**把这一行的具体值抄进断言**。那种断言在这一行
 *    上红绿都对，换一行就永远红 —— 它把一条参数化用例退化成了一条一次性用例，而报告里
 *    看不出区别（红的那一行本来就红）。
 */

/** 模板的数据面：CSV 的列名与全部数据行 */
export interface VariantFacts {
  readonly columns: readonly string[];
  readonly rows: readonly VariantRow[];
}

/** 读模板的 CSV / 数据集。路径相对模板文件或按数据集名解析 —— 与加载期展开同一套规则 */
export function variantFacts(template: EvalCase, datasetsDir?: string): VariantFacts {
  if (template.dataset !== undefined) {
    const ds = loadDataset(datasetsDir ?? datasetsDirForCase(template.path), template.dataset);
    return { columns: ds.columns, rows: ds.rows };
  }
  const file = template.variants;
  if (file === undefined) {
    throw new HarnessError(
      'eval.invalid',
      `${template.path} 不是参数化模板 —— 起草参数化分支只该被 variants / dataset 用例走到`,
    );
  }
  const csvPath = resolve(dirname(template.path), file);
  const rows = parseCsv(readFileSync(csvPath, 'utf8'), `${template.path}: variants=${file}`);
  const first = rows[0];
  return { columns: first === undefined ? [] : Object.keys(first.cells), rows };
}

/**
 * 断言里写死了**这一行独有**的值。
 *
 * 判法是机械的：拿这一行的每个单元格，与其它行的同一列比较，只在这一行出现的值就是
 * 「这一行的具体值」；断言里出现它（长度 ≥ 2，单字符几乎都是噪音）即为写死。
 *
 * 为什么必须拒而不是警告：写死的断言在**这一行**上红绿都成立，于是红绿双跑会放过它，
 * 而它在其它行上从一开始就红 —— 那 N-1 行自此永远失败，读的人会以为「模型在这批数据
 * 上不行」。这正是参数化要消灭的那种「改一处要改二十遍」。
 */
export function rowSpecificProblem(
  assertions: readonly string[],
  facts: VariantFacts,
  key: string,
): string | undefined {
  const mine = facts.rows.find((r) => r.key === key);
  if (mine === undefined) return undefined;
  const others = facts.rows.filter((r) => r.key !== key);
  const unique: string[] = [];
  for (const col of facts.columns) {
    const value = mine.cells[col] ?? '';
    if (value.length < 2) continue;
    if (others.some((r) => (r.cells[col] ?? '') === value)) continue;
    unique.push(value);
  }
  for (const line of assertions) {
    for (const value of unique) {
      if (!line.includes(value)) continue;
      return (
        `断言 "${line}" 里写死了这一行的具体值「${value}」—— 这条用例是参数化模板，` +
        `同一份断言还要用在其它 ${others.length} 行上。改成与数据无关的断言（状态 / 计数 / 收尾），` +
        `或用占位符写成 {{${columnOf(mine, value)}}}（可用的列：${facts.columns.join(', ')}）`
      );
    }
  }
  return undefined;
}

function columnOf(row: VariantRow, value: string): string {
  for (const [col, cell] of Object.entries(row.cells)) {
    if (cell === value) return col;
  }
  return '列名';
}

/** 占位符化的结果：改后的断言，以及每一处替换（进 note，人要知道为什么断言变了） */
export interface PlaceholderFix {
  readonly assertions: readonly string[];
  readonly replaced: readonly { readonly from: string; readonly to: string }[];
}

/**
 * 把断言里「这一行独有的值」换成 `{{列名}}` —— 机械可做，就不该指望模型自觉。
 *
 * `rowSpecificProblem` 是拒（写死的断言在其它行上永远红）。但拒掉整份草稿把人叫回来
 * 改一条断言，代价远大于直接替换：`expenses.A-201.status=pending` 与
 * `expenses.{{id}}.status=pending` 在**这一行**上完全等价，而后者对所有行都成立。
 *
 * 2026-12-02 `examples/rsi-ledger` 上真机验证过：model 起草时把 `A-201` 写进了 effects
 * 断言，校验拒绝并给出正确建议，但一轮起草就此白跑。替换是确定性的，不需要再花一次调用。
 *
 * 只替换**这一行独有**的值（与 `rowSpecificProblem` 同一套判据）：多行共有的值换成占位符
 * 反而会让断言在那些行上失去意义。
 */
export function placeholderize(
  assertions: readonly string[],
  facts: VariantFacts,
  key: string,
): PlaceholderFix {
  const mine = facts.rows.find((r) => r.key === key);
  if (mine === undefined) return { assertions, replaced: [] };
  const others = facts.rows.filter((r) => r.key !== key);
  const replaced: { from: string; to: string }[] = [];
  const out = assertions.map((line) => {
    let next = line;
    for (const col of facts.columns) {
      const value = mine.cells[col] ?? '';
      if (value.length < 2) continue;
      if (others.some((r) => (r.cells[col] ?? '') === value)) continue;
      if (!next.includes(value)) continue;
      const placeholder = `{{${col}}}`;
      next = next.split(value).join(placeholder);
      replaced.push({ from: value, to: placeholder });
    }
    return next;
  });
  return { assertions: out, replaced };
}
