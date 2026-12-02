import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../../src/config/index.ts';
import { loadEvalCases } from '../../src/evals/case/load.ts';
import {
  draftsDir,
  promoteDraft,
  renderDraft,
  sidecarPath,
  writeSidecar,
} from '../../src/rsi/case/draft-file.ts';
import {
  appendHoldoutUse,
  holdoutProgress,
  pickHoldoutBatch,
} from '../../src/rsi/verify/holdout-batch.ts';

/**
 * H-4：批次号必须在**提升**时分配，而不是起草时写死。
 *
 * 起草与提升之间可能隔几小时，中间另一份草稿先被提升、并在几轮里被用掉。批次号
 * 若在起草时就烤进文件，那条新用例会挂着一个**已经消耗过**的批号：它永远不被选中，
 * 而 holdout 的批次数还会提前见底（「全部批次都用过了」）。
 */

const CASE = {
  name: 'base-1',
  task: '做点事',
  expect: { contains: ['ok'] },
  path: 'evals/base-1.md',
};

function caseFile(phase: number | undefined): string {
  return [
    '---',
    'name: base-1',
    'split: holdout',
    ...(phase === undefined ? [] : [`phase: ${phase}`]),
    'expect_contains: ok',
    '---',
    '',
    '做点事',
    '',
  ].join('\n');
}

function setup(): string {
  const root = mkdtempSync(join(tmpdir(), 'harness-phase-'));
  mkdirSync(join(root, 'evals'), { recursive: true });
  // 已有两批、且都被用过了：下一批必须是 3
  for (const p of [1, 2]) {
    writeFileSync(
      join(root, 'evals', `base-${p}.md`),
      caseFile(p).replace('base-1', `base-${p}`),
      'utf8',
    );
  }
  // 至少一条 train：loadEvalCases 拒绝「全留出」的用例集（RSI 就无从归因了）
  writeFileSync(
    join(root, 'evals', 'train-1.md'),
    '---\nname: train-1\nexpect_contains: ok\n---\n\n做点事\n',
    'utf8',
  );
  const config = loadConfig(root);
  for (const p of [1, 2]) {
    appendHoldoutUse(config, {
      at: Date.now(),
      cycleId: `c${p}`,
      proposalId: `p${p}`,
      phase: p,
      cases: [`base-${p}`],
      passed: true,
      reason: 'ok',
    });
  }
  return root;
}

/** 造一份 verified 草稿：正文与断言都按当前 `renderDraft` 的形态渲染 */
function draft(root: string, name: string): string {
  const config = loadConfig(root);
  mkdirSync(draftsDir(config), { recursive: true });
  const path = join(draftsDir(config), `${name}--strict.md`);
  writeFileSync(
    path,
    renderDraft(
      // 用例名由 base 派生（`<名字>--strict`），所以每份草稿给一个自己的 base 名
      { ...CASE, name, path: join(root, 'evals', 'base-1.md') } as never,
      ['expect_contains: 新增的这一条'],
      { split: true },
    ),
    'utf8',
  );
  writeSidecar(path, {
    case: `${name}--strict`,
    status: 'verified',
    note: '红绿双跑成立',
    from: 'p-1',
    target: 'agent:main',
    assertions: ['expect_contains: 新增的这一条'],
    rationale: '因为所以要加',
    red: { samples: 1, passed: 0, failures: ['缺'] },
    green: { samples: 1, passed: 1, failures: [] },
    at: new Date().toISOString(),
  });
  return path;
}

describe('草稿的批次号在提升时才分配（H-4）', () => {
  it('起草时渲染的正文里没有 phase（不烤一个会过期的号）', () => {
    const root = setup();
    const path = draft(root, 'new');
    assert.doesNotMatch(readFileSync(path, 'utf8'), /^phase:/m);
  });

  it('提升时按当时的进度分配，并写回文件', () => {
    const root = setup();
    const path = draft(root, 'new');
    const r = promoteDraft(loadConfig(root), 'new--strict');
    assert.equal(r.phase, 3, '已有两批 ⇒ 第三批');
    assert.match(readFileSync(r.to, 'utf8'), /^phase: 3$/m);
    assert.equal(
      loadEvalCases(loadConfig(root).evalsDir).find((c) => c.name === 'new--strict')?.phase,
      3,
    );
  });

  it('先提升的那份被用掉之后，后提升的那份拿到**下一个**批号（不是同一个）', () => {
    const root = setup();
    const first = draft(root, 'a');
    const second = draft(root, 'b');
    assert.notEqual(first, second);
    const ra = promoteDraft(loadConfig(root), 'a--strict');
    // a 那一批被一轮用掉
    appendHoldoutUse(loadConfig(root), {
      at: Date.now(),
      cycleId: 'c3',
      proposalId: 'p3',
      phase: ra.phase,
      cases: ['a--strict'],
      passed: true,
      reason: 'ok',
    });
    const rb = promoteDraft(loadConfig(root), 'b--strict');
    assert.equal(rb.phase, ra.phase + 1, '旧实现会给出同一个批号（起草时就写死了）');

    const progress = holdoutProgress(
      loadConfig(root) as never,
      loadEvalCases(loadConfig(root).evalsDir),
    );
    const pick = pickHoldoutBatch(progress);
    assert.equal(pick.ok, true);
    assert.equal(pick.ok && pick.batch.phase, rb.phase, '新提上来的那一批必须真的能被选中');
  });

  it('草稿里已经有 phase 行（手写的）⇒ 按提升时的进度改写，不留旧号', () => {
    const root = setup();
    const path = draft(root, 'hand');
    writeFileSync(
      path,
      readFileSync(path, 'utf8').replace('split: holdout\n', 'split: holdout\nphase: 99\n'),
      'utf8',
    );
    const r = promoteDraft(loadConfig(root), 'hand--strict');
    assert.equal(r.phase, 3);
    assert.match(readFileSync(r.to, 'utf8'), /^phase: 3$/m);
    assert.doesNotMatch(readFileSync(r.to, 'utf8'), /^phase: 99$/m);
  });

  it('sidecar 仍在时才算 verified（提升不猜）', () => {
    const root = setup();
    const path = draft(root, 'noside');
    const side = sidecarPath(path);
    writeFileSync(side, '{}', 'utf8');
    assert.throws(() => promoteDraft(loadConfig(root), 'noside--strict'), /没通过红绿双跑/);
  });
});
