import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PgClient } from '@migor/agentia-pg';
import { PgStore } from '../../src/store/pg.ts';

/**
 * 查询形状守卫：**列表不带 `raw`，详情才带**。
 *
 * 为什么需要一条断言：`raw` 是整份报告 / 轮次 JSON，占这两张表体积的九成（NAS 上
 * cycle 平均 18 kB/行，全在 TOAST 里）。`select *` 写起来最短，跑起来也不会报错 ——
 * 它只是慢，而"慢"在 2000 行的库上看上去完全正常（9.95 ms）。这种退化没有人会
 * 在 review 里发现，只会在某天分页翻到 200 页时被发现。
 *
 * 断言的写法是**看发出去的 SQL**，不是看返回对象：`rowToRun` 本来就会丢掉多余字段，
 * 所以从返回值上完全看不出库多搬了东西。注释也不参与比对（`PgStore` 的注释里就写着
 * 「不用 `select *`」这句），只有实际下发的语句算数。
 */

async function sqlSent(run: (store: PgStore) => Promise<unknown>): Promise<string[]> {
  const seen: string[] = [];
  const client = {
    query: async (text: string) => {
      seen.push(text);
      return { rows: [] };
    },
  } as unknown as PgClient;
  await run(new PgStore(client, 'rsi-lab'));
  return seen;
}

/** `count(*)` 是聚合不是"整行"，去掉它才能把"有没有拿星号"问清楚 */
function withoutAggregates(sql: string): string {
  return sql.replace(/count\(\*\)/gi, 'count_all');
}

describe('读数库查询形状', () => {
  it('runs() 不拿星号、不拿 raw', async () => {
    const [head] = await sqlSent((s) => s.runs({}));
    const sql = head ?? '';
    assert.notEqual(sql, '', 'runs() 没有发出查询');
    assert.ok(
      !withoutAggregates(sql).includes('*'),
      `runs() 的 select 里又出现了星号（会把 raw 一起搬出来）：\n${sql}`,
    );
    assert.ok(!/\braw\b/i.test(sql), `runs() 把 raw 拉出来了，列表只要摘要：\n${sql}`);
  });

  it('cycles() 不拿星号、不拿 raw', async () => {
    const [head] = await sqlSent((s) => s.cycles(10));
    const sql = head ?? '';
    assert.notEqual(sql, '', 'cycles() 没有发出查询');
    assert.ok(
      !withoutAggregates(sql).includes('*'),
      `cycles() 的 select 里又出现了星号（50 行就是近 1 MB 的 TOAST）：\n${sql}`,
    );
    assert.ok(!/\braw\b/i.test(sql), `cycles() 把 raw 拉出来了：\n${sql}`);
  });

  it('详情仍然带 raw —— 「展开原始 JSON」靠它', async () => {
    // 反过来也断言一次：省掉 raw 的地方不许蔓延到详情页，否则那个折叠块会静默变空
    const [runSql] = await sqlSent((s) => s.run('r.json'));
    const [cycleSql] = await sqlSent((s) => s.cycle('c-1'));
    assert.match(runSql ?? '', /\braw\b/, 'run() 少了 raw，详情页的原始 JSON 会是空的');
    assert.match(cycleSql ?? '', /\braw\b/, 'cycle() 少了 raw，详情页的原始 JSON 会是空的');
  });
});
