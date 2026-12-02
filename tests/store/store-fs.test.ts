import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { loadConfig } from '../../src/config/index.ts';
import { FileStore } from '../../src/store/fs.ts';
import { cleanupFixtures, storeFixture, write } from '../helpers/store-fixture.ts';

/**
 * 文件后端的测试。
 *
 * 它不是"旧实现的兼容层"：`harness serve` 在不装数据库时的默认后端就是它，而
 * `docker compose` 那套用的是 PG。两个后端若在某些页面上给出不同数字，用户看到的是
 * "同一份数据，两台机器上两个结论" —— 所以这里逐方法对照着库那边的断言来写。
 */

after(() => cleanupFixtures());

describe('文件后端 · 列表与详情', () => {
  it('报告按时间倒序、支持筛选与分页', async () => {
    const store = new FileStore(loadConfig(storeFixture()));
    const all = await store.runs({});
    assert.equal(all.total, 2);
    assert.equal(all.items[0]?.name, '2026-11-02T00-00-00-000Z.json');
    assert.equal(all.items[0]?.costUsd, 0.0125);
    assert.equal(all.items[1]?.costUsd, null);

    assert.equal((await store.runs({ onlyFailed: true })).total, 1);
    assert.equal((await store.runs({ q: '11-01' })).total, 1);
    assert.equal((await store.runs({ since: '2026-11-01T12:00:00Z' })).total, 1);
    const paged = await store.runs({ limit: 1, offset: 1 });
    assert.equal(paged.items.length, 1);
    assert.equal(paged.items[0]?.name, '2026-11-01T00-00-00-000Z.json');
    // 越界 offset 给空页而不是炸
    assert.deepEqual((await store.runs({ offset: 99 })).items, []);
  });

  it('报告详情带原件路径，不存在时返回 null', async () => {
    const store = new FileStore(loadConfig(storeFixture()));
    const detail = await store.run('2026-11-01T00-00-00-000Z.json');
    assert.ok(detail?.rawPath?.endsWith('2026-11-01T00-00-00-000Z.json'));
    assert.equal(detail?.cases.length, 2);
    assert.equal(await store.run('没有这份.json'), null);
  });

  it('趋势图左旧右新', async () => {
    const store = new FileStore(loadConfig(storeFixture()));
    const trend = await store.trend(10);
    assert.equal(trend.length, 2);
    assert.equal(trend[0]?.passRate, 0.5);
    assert.equal(trend[1]?.passRate, 1);
  });
});

describe('文件后端 · 轮次与账本', () => {
  it('轮次列表与详情口径一致', async () => {
    const store = new FileStore(loadConfig(storeFixture()));
    const list = await store.cycles(10);
    assert.equal(list.length, 1);
    assert.deepEqual(list[0]?.acceptedIds, ['p-keep']);
    assert.equal(list[0]?.shrink, true);

    const detail = await store.cycle('cycle-1');
    assert.ok(detail);
    assert.equal(detail.verifiedDetail.length, 2);
    assert.equal(detail.verifiedDetail.find((v) => v.proposalId === 'p-keep')?.adopted, true);
    assert.equal(detail.raw !== null, true);
    assert.equal(await store.cycle('没有这一轮'), null);
  });

  it('账本：新的在前、可按结论/类型/关键词筛', async () => {
    const store = new FileStore(loadConfig(storeFixture()));
    const all = await store.journal({});
    assert.equal(all.total, 2);
    // 文件里是 append-only，读出来必须倒序 —— 与库的 `order by seq desc` 一致
    assert.equal(all.entries[0]?.proposalId, 'p-drop');

    const rejected = await store.journal({ status: 'rejected' });
    assert.equal(rejected.total, 1);
    assert.equal(rejected.accepted, 0);
    assert.equal((await store.journal({ kind: 'code' })).entries.length, 1);
    assert.equal((await store.journal({ q: 'agent:main' })).entries.length, 1);
    assert.equal((await store.journal({ q: '匹配不到任何东西' })).total, 0);
    assert.equal((await store.journal({ limit: 1, offset: 1 })).entries.length, 1);
  });
});

describe('文件后端 · 预算与统计', () => {
  it('没有预算文件时是 null（而不是 0 美元）', async () => {
    const root = storeFixture();
    const store = new FileStore(loadConfig(root));
    assert.ok(await store.spend());
    write(join(root, '.workspace', 'rsi', 'spend.json'), '{ 坏掉的 JSON');
    // 坏文件不是"没花钱"：读不出来就说读不出来。只读面也不许改名备份（判据 15）
    assert.equal(await store.spend(), null);
  });

  it('统计里的 liveAccepted 排除了已被回滚的采纳', async () => {
    const root = storeFixture();
    const store = new FileStore(loadConfig(root));
    assert.equal((await store.stats()).liveAccepted, 1);

    // 追加一条回滚记录：同 kind + 同 proposalId 的采纳不再算"生效中"
    const journalPath = join(root, '.workspace', 'rsi', 'journal.jsonl');
    const revert = JSON.stringify({
      at: Date.UTC(2026, 10, 2, 3, 0, 0),
      proposalId: 'p-keep',
      kind: 'asset',
      status: 'accepted',
      target: 'agent:main',
      reason: '回滚',
      reverted: true,
    });
    appendFileSync(journalPath, `${revert}\n`);
    const after = await store.stats();
    assert.equal(after.journal, 3);
    assert.equal(after.liveAccepted, 0, '被回滚的采纳不该继续算"生效中"');
  });
});
