import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * 测试用工作区夹具：两份报告、一轮 RSI、两条账本、一个预算窗口。
 *
 * 抽到 helper 里是因为 `FileStore` 与 `PgStore` 的测试必须吃**同一份**数据 ——
 * "两个后端对同一份工作区给出同一组结论"这条断言（`ReadStore` 存在的全部理由）
 * 只有在夹具共用时才成立。
 */

const workspaces: string[] = [];

export function cleanupFixtures(): void {
  // 只在测试文件的 after() 里调；递归清掉 .workspace 那几层
  for (const w of workspaces) rmSync(w, { recursive: true, force: true });
}

export function write(path: string, body: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, body);
}

/** 造一份夹具工作区，返回根目录。目录注册进 cleanupFixtures() */
export function storeFixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'harness-store-'));
  workspaces.push(root);

  write(
    join(root, 'harness.config.json'),
    JSON.stringify({ appName: 'Store Test', store: { urlEnv: 'HARNESS_TEST_DB' } }),
  );

  // 资产：`discoverAssets` 要求至少能解析出 agent，看板也靠它算「标签」
  write(
    join(root, 'agents', 'main.md'),
    '---\nname: main\nversion: 1\ndescription: 主 agent\ntools: []\n---\n\n你是财务分析员。\n',
  );
  write(join(root, 'evals', 'case-a.md'), '# case-a\n');
  write(join(root, 'evals', 'case-b.md'), '# case-b\n');

  const reports = join(root, '.workspace', 'reports');
  write(
    join(reports, '2026-11-01T00-00-00-000Z.json'),
    JSON.stringify({
      schemaVersion: 2,
      finishedAt: '2026-11-01T00:00:00.000Z',
      agent: 'main@1',
      model: 'test-model',
      total: 2,
      passed: 1,
      tokens: 1000,
      costKnown: false,
      assetFingerprint: 'fp-old',
      cases: [
        {
          name: 'case-a',
          passed: true,
          tokens: 400,
          iterations: 1,
          durationMs: 1200,
          routedTo: 'main',
          task: '算一下这张票的逾期天数',
          samples: 2,
          passedSamples: 2,
          skills: ['billing'],
        },
        {
          name: 'case-b',
          passed: false,
          tokens: 600,
          iterations: 3,
          // 老报告用单数 `failure`：合并进 failures 数组，出口不留两种形状
          failure: '正文不匹配 /结论：/',
        },
      ],
    }),
  );
  write(
    join(reports, '2026-11-02T00-00-00-000Z.json'),
    JSON.stringify({
      schemaVersion: 2,
      finishedAt: '2026-11-02T00:00:00.000Z',
      agent: 'main@1',
      model: 'test-model',
      total: 2,
      passed: 2,
      tokens: 900,
      costKnown: true,
      costUsd: 0.0125,
      assetFingerprint: 'fp-new',
      cases: [
        { name: 'case-a', passed: true, tokens: 450, iterations: 1 },
        { name: 'case-b', passed: true, tokens: 450, iterations: 1, failures: [] },
      ],
    }),
  );

  write(
    join(root, '.workspace', 'rsi', 'cycles', '2026-11-02T01-00-00-000Z.json'),
    JSON.stringify({
      schema: 3,
      cycleId: 'cycle-1',
      at: '2026-11-02T01:00:00.000Z',
      dryRun: false,
      tokens: 5000,
      costUsd: 0.02,
      shrink: true,
      holdoutBatch: 'batch-1',
      verified: [
        {
          proposal: {
            id: 'p-keep',
            patch: { target: 'agent:main' },
            manifest: { prediction: '把「结论：」写在第一个字' },
          },
          baseline: { passed: 1, total: 2, cases: [] },
          candidate: { passed: 2, total: 2, cases: [] },
        },
        {
          proposal: { id: 'p-drop', patch: { target: 'skill:example' } },
          baseline: { passed: 1, total: 2, cases: [] },
          candidate: { passed: 1, total: 2, cases: [] },
          gate: { reason: '通过率没变，token 涨 21.3%' },
        },
      ],
      accepted: [{ id: 'p-keep', patch: { target: 'agent:main' } }],
    }),
  );

  const journal = [
    {
      at: Date.UTC(2026, 10, 2, 1, 0, 0),
      proposalId: 'p-keep',
      kind: 'asset',
      status: 'accepted',
      target: 'agent:main',
      reason: '修好 1 条，通过率 +50pt',
      assetsBefore: 'aaa',
      assetsAfter: 'bbb',
      before: '旧提示词',
      after: '新提示词',
      manifest: { prediction: '应该修好 case-b' },
    },
    {
      at: Date.UTC(2026, 10, 2, 2, 0, 0),
      proposalId: 'p-drop',
      kind: 'code',
      status: 'rejected',
      target: 'src/run/runner.ts',
      reason: '回归门拒绝：token 涨 21.3%',
    },
  ];
  write(
    join(root, '.workspace', 'rsi', 'journal.jsonl'),
    `${journal.map((e) => JSON.stringify(e)).join('\n')}\n`,
  );

  write(
    join(root, '.workspace', 'rsi', 'spend.json'),
    JSON.stringify({
      startedAt: Date.UTC(2026, 10, 2, 0, 0, 0),
      usd: 0.0342,
      tokens: 12345,
      runs: 11,
    }),
  );

  return root;
}
