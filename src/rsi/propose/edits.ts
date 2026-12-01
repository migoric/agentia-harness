import { HarnessError } from '../../errors.js';

/**
 * 最小编辑 —— 提案的第二种输出形状。
 *
 * 背景：提案的缺省形状是**整篇重写**（`AssetPatch.before/after` 都是全文）。它有两个
 * 代价，和正确性无关：
 *
 * 1. **说不清哪一句生效**。改完之后用例从红变绿，但账本里只有「两份全文」，人要靠
 *    肉眼 diff 才知道是哪一处起了作用 —— 而 RSI 的下一个动作（下一轮改哪里）需要的
 *    正是这个答案；
 * 2. **措辞漂移**。整篇重写会让模型顺手改掉一堆与本次修复无关的句子，其中任何一句
 *    都可能弄坏另一条用例（回归门会拒，但那一轮的钱已经花了）。
 *
 * 所以这里给「台阶」加一级：提案可以只交 `edits: [{find, replace}]`，由 harness 折算
 * 成新正文。**落盘的形状一点没变** —— `ItemPatch.before/after` 仍是全文，验证、采纳、
 * 回滚、账本一律不动。这一层只回答「怎么从 before 得到 after」。
 *
 * 三条边界，都是为了不让它变成「整篇重写的后门」：
 * - `find` 必须在正文里**恰好出现一次**（0 次 = 找不到，多次 = 定位不唯一，一律拒，
 *   不许猜第一个）；
 * - `find` 不许是整篇正文，也不许占正文一半以上（那是重写，请直接交正文）；
 * - 应用完还要**二次校验**：每条的 `replace` 必须仍在最终正文里 —— 后一条把前一条
 *   的产物覆盖掉，说明提案自相矛盾。
 */
export interface Edit {
  readonly find: string;
  readonly replace: string;
}

/** 单条 `find` 允许占正文的比例上限（超过它就是在重写，不是在编辑） */
const MAX_FIND_RATIO = 0.5;

/**
 * 从模型输出里认出「这是 edits 形态」。
 *
 * 只认**整个输出就是一个 JSON 对象**且带非空 `edits` 数组这一种形态：
 * - 不是 JSON ⇒ `undefined`，交给正文解析（旧路径逐位不变）；
 * - 是 JSON 但 `edits` 形状不对 ⇒ 抛错（那是**想去**那条路却写坏了，静默退回正文
 *   会把一条坏补丁当成一条坏改写，错误信息会指错方向）。
 */
export function parseEdits(text: string): readonly Edit[] | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    // 以 `{` 开头却不是合法 JSON：可能只是正文恰好以 `{` 开头（JSON 片段、代码示例）。
    // 交给正文解析是唯一不丢信息的选择 —— 那边会按 Markdown 正文原样收下
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null) return undefined;
  const list = (raw as { edits?: unknown }).edits;
  if (!Array.isArray(list) || list.length === 0) return undefined;
  return list.map((item, i) => {
    const o = item as { find?: unknown; replace?: unknown };
    if (typeof o?.find !== 'string' || o.find === '') {
      throw new HarnessError('asset.invalid', `edits[${i}].find 必须是非空字符串`);
    }
    if (typeof o.replace !== 'string') {
      throw new HarnessError(
        'asset.invalid',
        `edits[${i}].replace 必须是字符串（可以是空串=删掉）`,
      );
    }
    return { find: o.find, replace: o.replace };
  });
}

/**
 * 把 edits 折算成新正文。任何一条不合法都整份拒 —— 与 `parseProposalBody` 的非白名单
 * 字段同一条纪律：接受一半会让人以为另一半也生效了。
 */
export function applyEdits(before: string, edits: readonly Edit[], source: string): string {
  const base = before.trim();
  if (edits.length === 0) {
    throw new HarnessError(
      'asset.invalid',
      `${source}: edits 是空数组 —— 没有改动就没有可验证的东西`,
    );
  }
  let text = base;
  const seen = new Set<string>();
  for (const [i, edit] of edits.entries()) {
    if (seen.has(edit.find)) {
      throw new HarnessError(
        'asset.invalid',
        `${source}: edits[${i}] 与前面某一条的 find 完全相同 —— 同一处改两次，结果是猜的`,
      );
    }
    seen.add(edit.find);
    if (edit.find === base) {
      throw new HarnessError(
        'asset.invalid',
        `${source}: edits[${i}] 的 find 就是整篇正文 —— 那是重写，请直接交正文`,
      );
    }
    if (base.length > 200 && edit.find.length > base.length * MAX_FIND_RATIO) {
      throw new HarnessError(
        'asset.invalid',
        `${source}: edits[${i}] 的 find 占了正文 ${Math.round(
          (edit.find.length / base.length) * 100,
        )}%（上限 ${MAX_FIND_RATIO * 100}%）—— 这么大的一段请直接交正文，别用 edits 夹带重写`,
      );
    }
    const hits = occurrences(text, edit.find);
    if (hits === 0) {
      throw new HarnessError(
        'asset.invalid',
        `${source}: edits[${i}] 的 find 在正文里找不到` +
          (i === 0
            ? '（是不是把原文改了字？find 必须逐字取自当前正文）'
            : '（前面的 edits 已经改过这一段？）'),
      );
    }
    if (hits > 1) {
      throw new HarnessError(
        'asset.invalid',
        `${source}: edits[${i}] 的 find 在正文里出现 ${hits} 次 —— 定位不唯一。` +
          '把 find 写长一点，直到它只匹配一处',
      );
    }
    text = text.replace(edit.find, edit.replace);
  }
  if (text.trim() === base) {
    throw new HarnessError('asset.invalid', `${source}: edits 应用后正文没有变化`);
  }
  // 二次校验：**后面那条不许去改前面那条刚写进去的东西**。
  // 判据是「后一条的 find 出现在前一条的 replace 里」—— 它可判定、与顺序无关、
  // 不依赖子串巧合（`很简短。` 里恰好含 `简短。` 这种事不该让校验变松或变严）。
  // 出现这种情况时，两份声明互相矛盾：提案说的是「改 A」和「改 A 改出来的新句子」，
  // 而落盘的正文只体现后者 —— 那种「说改了两处、实际只有一处」的账最难查
  for (let j = 1; j < edits.length; j++) {
    for (let i = 0; i < j; i++) {
      const prev = edits[i];
      const cur = edits[j];
      if (prev === undefined || cur === undefined) continue;
      if (prev.replace.includes(cur.find)) {
        throw new HarnessError(
          'asset.invalid',
          `${source}: edits[${j}] 的 find 出现在 edits[${i}] 的 replace 里 —— ` +
            '你在改自己刚写进去的那句话，两份声明自相矛盾。合成一条 edit 再交',
        );
      }
    }
  }
  return text;
}

/** 子串出现次数（不重叠；`find` 已保证非空） */
function occurrences(text: string, find: string): number {
  let n = 0;
  let at = text.indexOf(find);
  while (at !== -1) {
    n++;
    at = text.indexOf(find, at + find.length);
  }
  return n;
}
