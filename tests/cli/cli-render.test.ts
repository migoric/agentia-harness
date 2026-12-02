import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import type { Flags } from '../../src/cli/args.ts';
import { balanceCommand } from '../../src/cli/commands/balance.ts';
import { historyCommand } from '../../src/cli/commands/history.ts';
import { doctor } from '../../src/cli/commands/rsi/doctor.ts';
import { journal, ledger, status } from '../../src/cli/commands/rsi/inspect.ts';
import { modeLine, rsiCommand } from '../../src/cli/commands/rsi/main.ts';
import { watchCommand } from '../../src/cli/commands/rsi/watch.ts';
import type { CliContext } from '../../src/cli/context.ts';
import { loadConfig } from '../../src/config/index.ts';
import { HarnessError } from '../../src/errors.ts';
import type { FailureMode } from '../../src/rsi/types.ts';
import { cleanupFixtures, storeFixture, write } from '../helpers/store-fixture.ts';

/**
 * 只读命令的渲染层：history / rsi status / journal / ledger / doctor。
 *
 * 这些命令此前一条断言都没有 —— 它们的产物是**给人看的表格**，没有返回值可断言，
 * 于是被当成"没什么可测的"。可它们恰恰是最容易静默坏掉的部分：列宽算错、抖动标记
 * 消失、把"没有数据"渲染成空表格。这里的断言只压三条：
 *
 * 1. 退出码（CI 靠它判断，`history --check` 的 1 不是失败而是"判据不可信"）；
 * 2. 关键事实在输出里出现（判据用例的抖动标记、体检的每一项）；
 * 3. `--json` 的输出必须能被解析（有机器在读它）。
 */

after(() => cleanupFixtures());

/** 抓住 stdout/stderr。命令用 `say`/`json`/`warn` 直接写，没有返回值可用 */
function capture(): { text(): string; restore(): void } {
  const out: string[] = [];
  const stdout = process.stdout.write.bind(process.stdout);
  const stderr = process.stderr.write.bind(process.stderr);
  const sink = (chunk: string | Uint8Array): boolean => {
    out.push(String(chunk));
    return true;
  };
  process.stdout.write = sink as typeof process.stdout.write;
  process.stderr.write = sink as typeof process.stderr.write;
  return {
    text: () => out.join(''),
    restore() {
      process.stdout.write = stdout;
      process.stderr.write = stderr;
    },
  };
}

function ctxFor(root: string, flags: Flags = {}): CliContext {
  return { root, config: loadConfig(root), flags, agent: undefined, needsModel: false };
}

/** 跑一条命令并返回 [退出码, 输出] */
async function run(fn: () => number | Promise<number>): Promise<[number, string]> {
  const cap = capture();
  try {
    return [await fn(), cap.text()];
  } finally {
    cap.restore();
  }
}

/** 两次历史运行，`flaky-case` 一次过、一次挂 —— 这正是"抖动"的定义 */
function withHistory(root: string): void {
  const run = (at: string, passed: boolean): Record<string, unknown> => ({
    schema: 1,
    at,
    agent: 'main@1',
    assets: 'fp',
    outcomes: [
      {
        name: 'flaky-case',
        passed,
        samples: 1,
        passedSamples: passed ? 1 : 0,
        tokens: 100,
        costUsd: 0.001,
        durationMs: 900,
      },
      {
        name: 'stable-case',
        passed: true,
        samples: 1,
        passedSamples: 1,
        tokens: 200,
        durationMs: 800,
      },
    ],
  });
  write(
    `${root}/.workspace/evals/history.jsonl`,
    `${JSON.stringify(run('2026-11-01T00:00:00.000Z', true))}\n${JSON.stringify(
      run('2026-11-02T00:00:00.000Z', false),
    )}\n`,
  );
}

describe('history · 时间维度', () => {
  it('没有历史时说清"为什么空"，而不是渲染一张空表', async () => {
    const [code, text] = await run(() => historyCommand(ctxFor(storeFixture())));
    assert.equal(code, 0);
    assert.match(text, /还没有历史/);
  });

  it('同一条用例既过又挂才算抖动；`--check` 因此退出 1', async () => {
    const root = storeFixture();
    withHistory(root);

    const [code, text] = await run(() => historyCommand(ctxFor(root)));
    assert.equal(code, 0, '不带 --check 时抖动只是提示，不是失败');
    assert.match(text, /flaky-case/);
    assert.match(text, /抖动/);
    assert.match(text, /50%/, '一次过一次挂 = 50%');

    // 稳定用例不该被标抖动
    const flakyRow = text.split('\n').find((l) => l.includes('flaky-case')) ?? '';
    const stableRow = text.split('\n').find((l) => l.includes('stable-case')) ?? '';
    assert.match(flakyRow, /抖动/);
    assert.doesNotMatch(stableRow, /抖动/);

    const [checkCode] = await run(() => historyCommand(ctxFor(root, { check: true })));
    assert.equal(checkCode, 1);
  });

  it('`--json` 的输出可被解析（有机器在读它）', async () => {
    const root = storeFixture();
    withHistory(root);
    const [, text] = await run(() => historyCommand(ctxFor(root, { json: true })));
    const parsed = JSON.parse(text) as { runs: number; cases: { name: string }[] };
    assert.equal(parsed.runs, 2);
    assert.equal(parsed.cases.length, 2);
  });

  it('坏行不拦主流程，但要出声', async () => {
    const root = storeFixture();
    withHistory(root);
    write(`${root}/.workspace/evals/history.jsonl`, '这不是 json\n');
    const [code, text] = await run(() => historyCommand(ctxFor(root)));
    assert.equal(code, 0, '一行读不出来不该让整条命令失败');
    assert.match(text, /读不出来/);
  });
});

describe('rsi 只读命令 · 在真实夹具上渲染', () => {
  it('status / journal / ledger 都能跑完并给出内容', async () => {
    const ctx = ctxFor(storeFixture());

    const [statusCode, statusText] = await run(() => status(ctx));
    assert.equal(statusCode, 0);
    assert.ok(statusText.trim().length > 0, 'status 不能什么都不打印');

    const [journalCode, journalText] = await run(() => journal(ctx));
    assert.equal(journalCode, 0);
    assert.match(journalText, /p-keep|p-drop/, '夹具里两条账本都要能读出来');

    const [ledgerCode, ledgerText] = await run(() => ledger(ctx));
    assert.equal(ledgerCode, 0);
    assert.match(ledgerText, /p-keep|p-drop/);
  });

  it('体检逐项列出，且不联网、不需要凭据', async () => {
    const [code, text] = await run(() => doctor(ctxFor(storeFixture())));
    assert.ok(code === 0 || code === 1, '体检的退出码只表示"有没有问题"');
    // 这八项是体检的全部覆盖面；少一项就意味着某类故障没人报
    for (const item of ['锁', '采纳', '远程', '账本', '轮次', '留出', '预算', '资产']) {
      assert.match(text, new RegExp(item), `体检必须覆盖「${item}」这一项`);
    }
  });

  it('体检 --json 可解析，ok 与 lines 互相对应', async () => {
    const [, text] = await run(() => doctor(ctxFor(storeFixture(), { json: true })));
    const parsed = JSON.parse(text) as { ok: boolean; lines: { problem: boolean }[] };
    assert.equal(
      parsed.ok,
      parsed.lines.every((l) => !l.problem),
    );
  });
});

describe('rsi 参数校验 · 用环境问题掩盖用法问题是不可接受的', () => {
  it('不存在的子命令列出可用项', async () => {
    await assert.rejects(
      () => rsiCommand(ctxFor(storeFixture()), 'nope'),
      (e: unknown) => {
        assert.ok(e instanceof HarnessError);
        assert.equal(e.code, 'config.invalid');
        assert.match(e.message, /doctor/);
        return true;
      },
    );
  });

  it('--remote 配给只读子命令时直接拒绝，不被静默忽略', async () => {
    await assert.rejects(
      () => rsiCommand(ctxFor(storeFixture(), { remote: 'http://127.0.0.1:1' }), 'status'),
      (e: unknown) => {
        assert.ok(e instanceof HarnessError);
        assert.match(e.message, /--remote 只用于跑轮次与回归检查/);
        return true;
      },
    );
  });
});

describe('rsi --watch · 开跑之前就把用法错误挡掉', () => {
  it('--watch 配 --dry-run 直接拒绝：常驻跑 dry-run 只会把同一轮重复到预算耗尽', async () => {
    const ctx = ctxFor(storeFixture(), { 'dry-run': true });
    await assert.rejects(
      () => watchCommand(ctx, async () => undefined),
      (e: unknown) => {
        assert.ok(e instanceof HarnessError);
        assert.equal(e.code, 'config.invalid');
        assert.match(e.message, /不能同时用/);
        return true;
      },
    );
  });

  it('--until 解析不了就报错，而不是当成"没到点"一直跑下去', async () => {
    const ctx = ctxFor(storeFixture(), { until: '明天早上' });
    await assert.rejects(
      () => watchCommand(ctx, async () => undefined),
      (e: unknown) => {
        assert.ok(e instanceof HarnessError);
        assert.match(e.message, /--until 要能被 Date\.parse 解析/);
        return true;
      },
    );
  });
});

describe('balance · 没有余额接口时要说清怎么开', () => {
  it('不是 DeepSeek 又没配 balance.url ⇒ 报错里带启用方法，而不是一句"不支持"', async () => {
    const root = storeFixture();
    // 夹具的 endpoint.baseURL 指向别处，balances 推导不出地址
    await assert.rejects(
      () => balanceCommand(ctxFor(root)),
      (e: unknown) => {
        assert.ok(e instanceof HarnessError);
        assert.equal(e.code, 'config.invalid');
        assert.match(e.message, /balance\.url/, '必须给出怎么配，否则用户卡在这里');
        return true;
      },
    );
  });
});

/**
 * B-2：「偏向改 X」这个标签与提案目标相反。
 *
 * 那一行取的是 `m.targets[0]`（失败用例**最常经过**的资产），而 `omission` 模式下
 * 候选表把主 agent 抬到第一。于是屏幕说 `skill:escalation`、提案改 `agent:main` ——
 * 读的人会去错文件里找问题。两个数都有用，但标签必须说清它是哪个。
 */
describe('rsi 轮次回执 · 「经过」不等于「提案目标」（B-2）', () => {
  const mode = (kind: FailureMode['kind'], targets: FailureMode['targets']): FailureMode => ({
    id: `${kind}:x`,
    kind,
    signature: '外部状态没改:status',
    count: 2,
    cases: ['b02'],
    samples: [],
    targets,
  });

  it('omission：两个数都在，且各自的标签不混', () => {
    // aim 是这一轮**实际提的**那条提案的目标（`patch.target`），由调用方从报告里取
    const line = modeLine(
      mode('omission', [{ target: 'skill:escalation', cases: ['b02'] }]),
      'main',
      'agent:main',
    );
    assert.match(line, /失败用例最常经过 skill:escalation/);
    assert.match(line, /提案目标 agent:main/);
    assert.doesNotMatch(line, /偏向改/, '「偏向改」是错的标签：它说的不是提案目标');
  });

  it('omission 但病根在技能：提案目标报技能，不按 kind 猜主 agent', () => {
    const line = modeLine(
      mode('omission', [{ target: 'skill:supplier_policy', cases: ['wh01'] }]),
      'main',
      'skill:supplier_policy',
    );
    assert.match(line, /提案目标 skill:supplier_policy/);
    assert.match(line, /归因指出病根在那份资产上/);
  });

  it('一条提案都没提出来：不替提案器许目标，只把规则说清', () => {
    const line = modeLine(
      mode('omission', [{ target: 'skill:supplier_policy', cases: ['wh01'] }]),
      'main',
    );
    assert.doesNotMatch(line, /提案目标 agent:main/, '没提出提案时不能印一个猜出来的目标');
    assert.match(line, /候选表首位取决于归因/);
  });

  it('非 omission：只报经过，不替提案器许一个目标', () => {
    const line = modeLine(
      mode('wrong_answer', [{ target: 'skill:refund_policy', cases: ['b01'] }]),
      'main',
    );
    assert.match(line, /失败用例最常经过 skill:refund_policy/);
    assert.doesNotMatch(line, /提案目标/);
  });

  it('没有任何资产被走过时如实说，而不是印一个空目标', () => {
    assert.match(modeLine(mode('unknown', []), 'main'), /（无资产命中）/);
  });
});
