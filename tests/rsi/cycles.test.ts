import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { type HarnessConfig, loadConfig } from '../../src/config/index.ts';
import { HarnessError } from '../../src/errors.ts';
import { writeCycle } from '../../src/rsi/loop.ts';
import { cyclesDir } from '../../src/rsi/paths.ts';
import { CYCLE_SCHEMA, findFailureMode, readCycles } from '../../src/rsi/record/cycles.ts';
import { readLedger } from '../../src/rsi/record/ledger.ts';

/**
 * `cycles/*.json` 的读取契约。
 *
 * 这层此前不存在：`regress` 与 `ledger` 各有一份读实现，且对同一条坏记录的反应不同
 * （一个 `HarnessError`、一个原生 `TypeError: report.verified is not iterable`）。
 * 这里的断言守两件事：坏记录一律可读地报错；老记录（无 `schema` / 无 `at`）照常可读。
 */

function project(): HarnessConfig {
  const root = mkdtempSync(join(tmpdir(), 'cycles-'));
  writeFileSync(join(root, 'harness.config.json'), '{}');
  const config = loadConfig(root);
  mkdirSync(cyclesDir(config), { recursive: true });
  return config;
}

function put(config: HarnessConfig, name: string, body: unknown): string {
  const path = join(cyclesDir(config), name);
  writeFileSync(path, `${JSON.stringify(body, null, 2)}\n`, 'utf8');
  return path;
}

function base(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    cycleId: '2026-01-01T00-00-00-000Z',
    modes: [],
    proposals: [],
    verified: [],
    accepted: [],
    rejected: [],
    dryRun: false,
    costUsd: 0,
    costKnown: true,
    ...extra,
  };
}

describe('cycles 读取：坏记录必须说清是哪儿坏', () => {
  it('缺 verified ⇒ HarnessError（曾经这里是 TypeError: not iterable）', () => {
    const config = project();
    put(config, 'a.json', { cycleId: 'a', accepted: [] });

    assert.throws(
      () => readCycles(config),
      (e: unknown) =>
        e instanceof HarnessError && e.code === 'rsi.no_signal' && /verified/.test(e.message),
    );
    // 账本与回归共用同一处判定：同一条坏记录不该在两处得到两种错误
    assert.throws(
      () => readLedger(config),
      (e: unknown) => e instanceof HarnessError,
    );
  });

  it('verified 里的条目缺 candidate.cases ⇒ 报出下标', () => {
    const config = project();
    put(config, 'a.json', base({ verified: [{ proposal: { id: 'p1' }, candidate: {} }] }));

    assert.throws(
      () => readCycles(config),
      (e: unknown) =>
        e instanceof HarnessError && /verified\[0\]\.candidate\.cases/.test(e.message),
    );
  });

  it('accepted 里的条目缺 id ⇒ 报出下标', () => {
    const config = project();
    put(config, 'a.json', base({ accepted: [{ patch: {} }] }));

    assert.throws(
      () => readCycles(config),
      (e: unknown) => e instanceof HarnessError && /accepted\[0\]\.id/.test(e.message),
    );
  });

  it('整个文件不是 JSON ⇒ 报路径，不跳过', () => {
    const config = project();
    const path = join(cyclesDir(config), 'a.json');
    writeFileSync(path, '{"cycleId":', 'utf8');

    assert.throws(
      () => readCycles(config),
      (e: unknown) => e instanceof HarnessError && e.message.includes(path),
    );
  });
});

describe('cycles 读取：版本与时间', () => {
  it('老记录（无 schema / 无 at）⇒ schemaVersion 0，时刻从 cycleId 反解', () => {
    const config = project();
    // 文件名与 cycleId 故意不一致：改文件名不该改变「这是哪一轮」
    put(config, 'renamed.json', base());

    const [record] = readCycles(config);
    assert.ok(record !== undefined);
    assert.equal(record.schemaVersion, 0);
    assert.equal(record.at, undefined);
    assert.equal(record.timeMs, Date.parse('2026-01-01T00:00:00.000Z'));
  });

  it('连 cycleId 都没有 ⇒ 用文件名兜底（不报错：文件名就是它的来源）', () => {
    const config = project();
    const { cycleId: _drop, ...rest } = base();
    put(config, '2026-03-04T05-06-07-008Z.json', rest);

    const [record] = readCycles(config);
    assert.equal(record?.cycleId, '2026-03-04T05-06-07-008Z');
    assert.equal(record?.timeMs, Date.parse('2026-03-04T05:06:07.008Z'));
  });

  it('`.` 开头的条目不算轮次（AppleDouble `._*.json` 是二进制元数据）', () => {
    // 起因是容器部署：工作区打成 tar 上岛时，macOS 的 `._<名字>.json` 跟着进去，
    // 「坏记录拒绝跳过」于是让回填整体失败、容器无限重启。
    const config = project();
    put(config, '2026-03-04T05-06-07-008Z.json', base());
    writeFileSync(join(cyclesDir(config), '._2026-03-04T05-06-07-008Z.json'), '\x00\x05\x16\x07');
    writeFileSync(join(cyclesDir(config), '.DS_Store'), '\x00\x00\x00\x01Bud1');

    const records = readCycles(config);
    assert.equal(records.length, 1);
    assert.equal(records[0]?.cycleId, '2026-01-01T00-00-00-000Z');
  });

  it('新记录 ⇒ schemaVersion 是写入值，时刻优先取 at 字段', () => {
    const config = project();
    put(
      config,
      '2026-03-04T05-06-07-008Z.json',
      base({ schema: CYCLE_SCHEMA, at: '2026-05-06T00:00:00.000Z' }),
    );

    const [record] = readCycles(config);
    assert.equal(record?.schemaVersion, CYCLE_SCHEMA);
    assert.equal(record?.timeMs, Date.parse('2026-05-06T00:00:00.000Z'));
  });

  it('文件名读不出时间 ⇒ 0（排到最后，但不阻塞整本账）', () => {
    const config = project();
    put(config, 'hand-renamed.json', base({ cycleId: 'hand-renamed' }));

    assert.equal(readCycles(config)[0]?.timeMs, 0);
  });

  it('writeCycle 落盘带 schema（读取侧据此迁移）', () => {
    const config = project();
    const report = writeCycle(config, {
      modes: [],
      proposals: [],
      verified: [],
      accepted: [],
      rejected: [],
      baseline: undefined,
      dryRun: true,
      costUsd: 0,
      costKnown: true,
      budget: undefined,
    });

    const raw = JSON.parse(readFileSync(report.path, 'utf8')) as { schema?: number };
    assert.equal(raw.schema, CYCLE_SCHEMA);
    assert.equal(readCycles(config)[0]?.dryRun, true);
  });

  /**
   * 写入侧一直写的是**对象**，读侧一度只认字符串 —— 于是它被静默丢弃，库里的
   * `holdout_batch` 列恒为 null（与 `shrink` 那次同一种错法）。这条断言钉住解析。
   */
  it('holdoutBatch 是对象 ⇒ 读得出批号与回流清单（不是静默丢弃）', () => {
    const config = project();
    put(
      config,
      'b.json',
      base({
        holdoutBatch: {
          phase: 2,
          cases: ['h1', 'h2'],
          priorUses: 1,
          enforced: true,
          promoted: ['h1'],
        },
      }),
    );

    const b = readCycles(config)[0]?.holdoutBatch;
    assert.equal(b?.phase, 2);
    assert.deepEqual(b?.cases, ['h1', 'h2']);
    assert.equal(b?.priorUses, 1);
    assert.equal(b?.enforced, true);
    assert.deepEqual(b?.promoted, ['h1']);
  });

  it('holdoutBatch 缺 phase 或 cases ⇒ 当没有（不读半拉子批次）', () => {
    const config = project();
    put(config, 'c.json', base({ holdoutBatch: { cases: ['h1'] } }));

    assert.equal(readCycles(config)[0]?.holdoutBatch, undefined);
  });
});

/**
 * `--mode` 的数据来源：模式 id → 那个模式下的失败用例。
 *
 * 读侧新增 `modes` 是为了让 `rsi case draft --mode` 不必再开第二个读点（AGENTS.md：
 * 同一份磁盘数据只能有一个读入口）。两条断言压住语义：取**最近一轮**（已修好的旧模式
 * 不该盖住当前那一条），以及「老记录没有 modes」= 不知道，不报错。
 */
describe('findFailureMode：按模式 id 取最近一轮的失败用例', () => {
  const mode = (id: string, cases: string[]) => ({
    id,
    kind: 'omission',
    signature: '外部状态没改:status',
    count: cases.length,
    cases,
    samples: [],
    targets: [],
  });

  it('同一个 id 出现在两轮里 ⇒ 取最近那一轮（按文件名时间序）', () => {
    const config = project();
    put(
      config,
      '2026-01-01T00-00-00-000Z.json',
      base({ cycleId: '2026-01-01T00-00-00-000Z', modes: [mode('omission:abc', ['old'])] }),
    );
    put(
      config,
      '2026-01-02T00-00-00-000Z.json',
      base({ cycleId: '2026-01-02T00-00-00-000Z', modes: [mode('omission:abc', ['b02', 'b03'])] }),
    );
    const hit = findFailureMode(config, 'omission:abc');
    assert.deepEqual(hit?.mode.cases, ['b02', 'b03']);
    assert.equal(hit?.cycleId, '2026-01-02T00-00-00-000Z');
  });

  it('没有这个模式 / 老记录没有 modes ⇒ undefined（不猜）', () => {
    const config = project();
    put(config, 'a.json', base());
    assert.equal(findFailureMode(config, 'omission:abc'), undefined);
  });
});

describe('cycles 读取：简化轮记录（形状必须与写入侧一致）', () => {
  /**
   * 写入的是 `ShrinkState` 对象，读侧却声明成 boolean 并按 boolean 过滤 —— 对象被
   * 静默丢弃，于是 `shrinkStateOf` 读遍历史也看不到任何一次简化轮，「走过一轮简化轮
   * 就复位」这条规则从未生效，连续两次成本被拒之后永久卡在简化轮。
   */
  it('对象形状的 shrink 要读回来，不能按 boolean 丢掉', () => {
    const config = project();
    put(
      config,
      '2026-01-01T00-00-00-000Z.json',
      base({
        shrink: {
          required: true,
          reason: '连续 2 次改写因成本被拒',
          sinceShrink: 1,
          growth: 0.2,
          basis: 'tokens',
          costRejects: 2,
        },
      }),
    );
    const [record] = readCycles(config);
    assert.equal(record?.shrink?.required, true);
    assert.equal(record?.shrink?.costRejects, 2);
    assert.equal(record?.shrink?.basis, 'tokens');
  });

  it('坏形状（不是对象 / 缺 required）⇒ 当缺席，不让整本账读不出来', () => {
    const config = project();
    put(config, 'a.json', base({ shrink: 'yes' }));
    put(config, 'b.json', base({ shrink: { reason: '没有 required' } }));
    const records = readCycles(config);
    assert.equal(records.length, 2);
    assert.equal(records[0]?.shrink, undefined);
    assert.equal(records[1]?.shrink, undefined);
  });
});

describe('cycles 读取：增量缓存（长进程不重复解析）', () => {
  it('文件没变 ⇒ 第二次读复用同一份解析结果', () => {
    const config = project();
    put(config, 'a.json', base({ tokens: 100 }));
    const first = readCycles(config);
    const second = readCycles(config);
    // 同一引用即「没有重新 parse」。数组本身是新的（调用方会 sort / filter 它），
    // 元素共享是因为 `CycleRecord` 是 readonly —— 没人能改到别人的历史
    assert.equal(second[0], first[0]);
    assert.notEqual(second, first);
  });

  it('文件变了 ⇒ 重新解析（缓存键是 mtime + size，不是路径）', () => {
    const config = project();
    put(config, 'a.json', base({ tokens: 100 }));
    const before = readCycles(config);
    put(config, 'a.json', base({ tokens: 999_999 }));
    const after = readCycles(config);
    assert.equal(after[0]?.tokens, 999_999);
    assert.notEqual(after[0], before[0], '内容变了还返回旧对象，就是缓存没失效');
  });

  it('新文件与已删除的文件都反映在下一次读里', () => {
    const config = project();
    put(config, 'a.json', base({}));
    assert.equal(readCycles(config).length, 1);
    put(config, 'b.json', base({}));
    assert.equal(readCycles(config).length, 2, '新文件必须被读到');
    rmSync(join(cyclesDir(config), 'a.json'));
    const after = readCycles(config);
    assert.equal(after.length, 1, '删掉的文件不该还留在缓存里');
    assert.equal(after[0]?.cycleId, '2026-01-01T00-00-00-000Z');
  });

  it('本进程刚写的记录立刻读得到', () => {
    const config = project();
    writeCycle(config, {
      modes: [],
      proposals: [],
      verified: [],
      accepted: [],
      rejected: [],
      baseline: undefined,
      budget: undefined,
      dryRun: false,
      costUsd: 0,
      costKnown: true,
    });
    const first = readCycles(config);
    assert.equal(first.length, 1);
    // 再读一次：这条是 `atomicWrite` 刚落的，缓存里必须有它（写侧主动失效保证）
    assert.equal(readCycles(config)[0], first[0]);
  });
});
