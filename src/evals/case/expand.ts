/**
 * 用例展开的统一入口：`variants`（用例私有 CSV）与 `dataset`（仓库级行表）共用同一套
 * 「模板 × 行」语义，展开后下游只看到一批独立用例。
 *
 * 分开成文件是因为 `variants.ts` 是纯粹的 CSV/占位符实现、`dataset.ts` 是数据集资产层，
 * 而「选哪条数据源并展开」是两者的组合点 —— 组合放这里，两边互不 import，避免环。
 */
import { dirname, resolve } from 'node:path';
import { HarnessError } from '../../errors.js';
import type { EvalCase } from '../types.js';
import { loadDataset } from './dataset.js';
import { checkNoPlaceholder, expandRows, parseCsv } from './variants.js';

export function expandCase(
  c: EvalCase,
  readText: (path: string) => string,
  datasetsDir: string,
): EvalCase[] {
  if (c.variants !== undefined && c.dataset !== undefined) {
    throw new HarnessError(
      'eval.invalid',
      `${c.path}: variants 与 dataset 只能写一个 —— 两条数据源不知道按哪个展开`,
    );
  }
  if (c.variants !== undefined) {
    const csvPath = resolve(dirname(c.path), c.variants);
    const rows = parseCsv(readText(csvPath), `${c.path}: variants=${c.variants}`);
    return expandRows(c, rows, `variants 指向的 ${c.variants}`);
  }
  if (c.dataset !== undefined) {
    const ds = loadDataset(datasetsDir, c.dataset);
    return expandRows(c, ds.rows, `dataset "${c.dataset}" 的 rows.csv`);
  }
  checkNoPlaceholder(c);
  return [c];
}
