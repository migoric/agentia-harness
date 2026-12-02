/**
 * 段级定位 —— 「大概该改哪一段」。
 *
 * 归因只到资产粒度（「改 agent:main」），而提案器拿到的是整篇正文。短提示词没问题，
 * 长正文（几千字、十几个小节）下让模型自己从头找位置，本质上是在赌它的检索能力：
 * 它经常改到结构上合理、但与这次失败无关的那一段。
 *
 * 这里做的是**纯规则**定位：拿失败证据里的关键词在正文里找命中的行，把命中行
 * ±1 行作为候选段落交给提案器。三条纪律：
 *
 * 1. **只进提示词，不进判决**。定位错了最坏是多读两段，不影响门；
 * 2. **定位不到就返回空**，不许瞎指 —— 一个错的位置比没有位置更贵，模型会信它；
 * 3. 不引模型、不做相似度：这一步必须是能单测的纯函数，否则它会变成第二个判官。
 */

export interface Region {
  /** 1-based 行号（人读） */
  readonly line: number;
  /** 命中行 + 上下文（最多 3 行），已裁掉首尾空行 */
  readonly text: string;
  /** 命中的关键词（让模型知道为什么是这一段） */
  readonly hits: readonly string[];
}

/** 太短的词会命中一切：中文 2 字、英文 4 字是「有意义的最小单位」的经验下界 */
const MIN_CJK = 2;
const MIN_LATIN = 4;

/**
 * 拉丁词：首字符必须是字母，其余至少 `MIN_LATIN - 1` 个。
 *
 * 从常量拼而不是把 `{3,}` 直接写进字面量：那个 3 是「英文 4 字」这条规矩的实现，
 * 写死之后常量就成了摆设（它此前正是因此被 lint 报成未使用），改了下界也不会有人
 * 想起还有第二个地方要改。
 */
const LATIN_WORD = new RegExp(`[A-Za-z][A-Za-z0-9_.-]{${MIN_LATIN - 1},}`, 'g');

/** 这些词出现在失败描述里，但对定位没有帮助（它们是断言措辞，不是资产里的内容） */
const STOP = new Set([
  '期望',
  '正文',
  '缺少',
  '包含',
  '不匹配',
  '外部状态',
  '工具',
  '序列',
  '不符',
  '失败',
  '通过',
  '断言',
  'token',
  'stopReason',
  'expect',
  'contains',
]);

/**
 * 从失败描述里抽关键词。
 *
 * 优先取**引号里的原文**（`正文缺少 "严重"` 里的 `严重` 就是原文，最准），再补中文词与
 * 英文词。抽不到就返回空 —— 「抽不到」与「抽到一堆通用词」是两件事，后者会让定位
 * 稳定地指向废话。
 */
export function keywordsOf(hints: readonly string[]): string[] {
  const out = new Set<string>();
  for (const hint of hints) {
    for (const m of hint.matchAll(/["「『]([^"」』]{2,40})["」』]/g)) {
      const v = m[1]?.trim();
      if (v !== undefined && v !== '') out.add(v);
    }
    for (const m of hint.matchAll(LATIN_WORD)) {
      const v = m[0];
      if (!STOP.has(v)) out.add(v);
    }
    for (const m of hint.matchAll(/[\u4e00-\u9fa5]{2,8}/g)) {
      const v = m[0];
      // 以断言措辞开头的词不是内容：`正文缺少内容` 的每个字都在这类描述里出现，
      // 拿它去定位会稳定地命中一切（也稳定地指向废话）
      if (v.length < MIN_CJK || STOP.has(v)) continue;
      if ([...STOP].some((w) => v.startsWith(w))) continue;
      out.add(v);
    }
  }
  // 长的先留：`refund_policy` 比 `refund` 更能定位；同时给条数量上限，
  // 关键词太多等于没有关键词（每行都能命中）
  return [...out].sort((a, b) => b.length - a.length).slice(0, 12);
}

/**
 * 在正文里找「大概该改的那几段」。
 *
 * 排序按命中关键词数降序、行号升序：命中多的更可能是主题段，平票时靠前的先给
 * （提示词的正文通常前重后轻）。相邻的命中合并成一个区域，避免三段全是同一节。
 */
export function suggestedRegions(body: string, hints: readonly string[], limit = 3): Region[] {
  const words = keywordsOf(hints);
  if (words.length === 0) return [];
  const lines = body.split(/\r?\n/);
  const scored = lines
    .map((text, i) => ({
      i,
      text,
      hits: words.filter((w) => text.includes(w)),
    }))
    .filter((r) => r.hits.length > 0 && r.text.trim() !== '')
    .sort((a, b) => b.hits.length - a.hits.length || a.i - b.i);

  const out: Region[] = [];
  const used = new Set<number>();
  for (const hit of scored) {
    if (out.length >= limit) break;
    // 与已选区域重叠（±1 行 + 已占用的行）就跳过：三段同一节等于只给了一段
    const span = [hit.i - 1, hit.i, hit.i + 1].filter((i) => i >= 0 && i < lines.length);
    if (span.some((i) => used.has(i))) continue;
    for (const i of span) used.add(i);
    const text = span
      .map((i) => lines[i] ?? '')
      .join('\n')
      .trim();
    out.push({ line: hit.i + 1, text, hits: hit.hits });
  }
  return out;
}
