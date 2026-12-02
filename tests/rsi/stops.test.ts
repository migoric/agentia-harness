import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../../src/config/index.ts';
import { appendStop, lastStop, readStops, stopsPath } from '../../src/rsi/record/stops.ts';

/**
 * 「停手留痕」的落盘纪律。
 *
 * 这个文件服务的是**第二天早上的人**：容器里跑了一夜、进程已经退了，唯一的答案是
 * `.workspace/rsi/stops.jsonl`。所以测的不是「能写文件」，而是三条会被运维依赖的性质：
 * 四种停手理由都留得下、坏行不吞掉后面的行、最后一条按**写入顺序**取。
 */
function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'harness-stops-'));
  writeFileSync(join(root, 'harness.config.json'), JSON.stringify({ appName: 'stops' }), 'utf8');
  return root;
}

const rec = (over: Partial<Parameters<typeof appendStop>[1]> = {}) => ({
  schema: 1,
  at: '2026-12-02T03:10:00.000Z',
  reason: 'budget',
  rounds: 3,
  acceptedRounds: 2,
  accepted: 2,
  costUsd: 0.42,
  costKnown: true,
  failures: 0,
  ...over,
});

describe('stops.jsonl', () => {
  it('四种停手理由各写一条，读回来一条不少、顺序不变', () => {
    const config = loadConfig(project());
    const reasons = ['budget', 'no_progress', 'error', 'signal'] as const;
    for (const reason of reasons) appendStop(config, rec({ reason }));

    const { records, corrupt } = readStops(config);
    assert.equal(corrupt, 0);
    assert.deepEqual(
      records.map((r) => r.reason),
      [...reasons],
    );
    // 一条一行的物理形状：cron 里 `tail -1 | jq` 是合法用法
    const text = readFileSync(stopsPath(config), 'utf8');
    assert.equal(text.trimEnd().split('\n').length, reasons.length);
  });

  it('末行半截（追加写到一半被 kill）⇒ 只丢那一行，且被算进 corrupt', () => {
    const config = loadConfig(project());
    appendStop(config, rec({ reason: 'budget' }));
    appendStop(config, rec({ reason: 'no_progress' }));
    // 模拟写到一半：没有换行、JSON 不完整
    writeFileSync(
      stopsPath(config),
      `${readFileSync(stopsPath(config), 'utf8')}{"schema":1,"at":"2026`,
      `utf8`,
    );

    const { records, corrupt } = readStops(config);
    assert.equal(records.length, 2);
    assert.equal(corrupt, 1);
    // 「最后一条」仍是最后一条**完整**记录 —— 半截行不该把上一条顶掉
    assert.equal(lastStop(config)?.reason, 'no_progress');
  });

  it('来自更新 schema 的行不猜：算 corrupt，不当成本版本的记录', () => {
    const config = loadConfig(project());
    appendStop(config, rec());
    appendStop(config, { ...rec(), schema: 2, reason: 'future_reason' });

    const { records, corrupt } = readStops(config);
    assert.equal(records.length, 1);
    assert.equal(corrupt, 1);
  });

  it('成本未知不读成 0：`costKnown:false` 原样保留（未知不是免费）', () => {
    const config = loadConfig(project());
    appendStop(config, rec({ costKnown: false, costUsd: 0.01 }));
    assert.equal(lastStop(config)?.costKnown, false);
    assert.equal(lastStop(config)?.costUsd, 0.01);
  });

  it('老记录只有 accepted 也读得动：归一化到 acceptedRounds（不改写盘上的历史）', () => {
    // 2026-12-02 之前写的行没有 `acceptedRounds`。读侧必须能对上，否则「昨天的
    // 停手记录」会在升级当天全部变成 corrupt
    const config = loadConfig(project());
    const old = {
      schema: 1,
      at: '2026-12-01T22:00:00.000Z',
      reason: 'max_rounds',
      rounds: 4,
      accepted: 3,
      costUsd: 0.5,
      costKnown: true,
      failures: 0,
    };
    mkdirSync(dirname(stopsPath(config)), { recursive: true });
    writeFileSync(stopsPath(config), `${JSON.stringify(old)}\n`, 'utf8');
    const last = lastStop(config);
    assert.equal(last?.acceptedRounds, 3);
    // 兼容字段也补齐：调用方只认 acceptedRounds，读回来的记录要能直接给出去
    assert.equal(last?.accepted, 3);
    assert.equal(readStops(config).corrupt, 0);
  });

  it('没有文件时读出空集合，不抛错（第一次跑 watch 之前的常态）', () => {
    const config = loadConfig(project());
    assert.deepEqual(readStops(config), { records: [], corrupt: 0 });
    assert.equal(lastStop(config), undefined);
  });
});
