/**
 * 最小编辑（A1）与段级定位（A2）。
 *
 * A1 要证明的是「台阶多了一级，楼梯没换」：提案可以只交 `edits`，但最终落盘的
 * `patch.before/after` 仍是全文 —— 验证、采纳、回滚、账本一个字都不用改。所以这里
 * 既钉 `applyEdits` 的四条边界（找不到 / 不唯一 / 整篇重写 / 自相矛盾），也钉
 * 「走 propose 之后 patch 是全文形态」。
 *
 * A2 钉的是「定位不到就返回空」：一个错的位置比没有位置更贵 —— 模型会把提示词里的
 * 任何内容当约束，包括一句它不该信的位置提示。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { scriptedClient } from '@migor/agentia';
import { discoverAssets } from '../../src/assets/discover.ts';
import { loadConfig } from '../../src/config/index.ts';
import { applyEdits, parseEdits } from '../../src/rsi/propose/edits.ts';
import { LlmProposer } from '../../src/rsi/propose/propose.ts';
import { keywordsOf, suggestedRegions } from '../../src/rsi/propose/region.ts';
import type { FailureMode } from '../../src/rsi/types.ts';

const USAGE = {
  input_tokens: 10,
  output_tokens: 5,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
};

function endTurn(text: string) {
  return {
    id: 'm',
    model: 'claude-opus-5',
    stop_reason: 'end_turn',
    usage: USAGE,
    content: [{ type: 'text', text }],
  };
}

describe('edits · 解析', () => {
  it('不是 JSON ⇒ undefined（交给正文解析，旧路径逐位不变）', () => {
    assert.equal(parseEdits('你是执行者。先核对订单。'), undefined);
  });

  it('以 { 开头但不是合法 JSON ⇒ undefined（可能只是正文以 { 开头）', () => {
    assert.equal(parseEdits('{ 这是一个示例，不是补丁 }'), undefined);
  });

  it('JSON 里没有 edits ⇒ undefined（不是这个形态，别抢正文的活）', () => {
    assert.equal(parseEdits('{"body":"x"}'), undefined);
    assert.equal(parseEdits('{"edits":[]}'), undefined);
  });

  it('合法形态 ⇒ 逐条取出', () => {
    const e = parseEdits('{"edits":[{"find":"a","replace":"b"},{"find":"c","replace":""}]}');
    assert.deepEqual(e, [
      { find: 'a', replace: 'b' },
      { find: 'c', replace: '' },
    ]);
  });

  it('形状不对 ⇒ 抛错（想去那条路却写坏了，静默退回正文会指错方向）', () => {
    assert.throws(() => parseEdits('{"edits":[{"find":"","replace":"b"}]}'), /find 必须是非空/);
    assert.throws(() => parseEdits('{"edits":[{"find":"a"}]}'), /replace 必须是字符串/);
  });
});

describe('edits · 折算成全文', () => {
  const body = [
    '# 退款流程',
    '',
    '先核对订单，再调用 issue_refund。',
    '',
    '# 输出格式',
    '简洁。',
  ].join('\n');

  it('单处替换按序生效', () => {
    const after = applyEdits(
      body,
      [
        {
          find: '先核对订单，再调用 issue_refund。',
          replace: '先核对订单与发票状态，再调用 issue_refund。',
        },
      ],
      't',
    );
    assert.match(after, /核对订单与发票状态/);
    assert.doesNotMatch(after, /订单，再调用/);
  });

  it('多段按序应用，只删不加也合法（replace 是空串）', () => {
    const after = applyEdits(
      body,
      [
        { find: '# 输出格式', replace: '# 输出要求' },
        { find: '简洁。', replace: '' },
      ],
      't',
    );
    assert.match(after, /# 输出要求/);
    assert.doesNotMatch(after, /简洁/);
  });

  it('find 找不到 ⇒ 拒（不许猜附近的那句）', () => {
    assert.throws(() => applyEdits(body, [{ find: '核对发票', replace: 'x' }], 't'), /找不到/);
  });

  it('find 出现两次 ⇒ 拒（定位不唯一，猜第一个就是错的来源）', () => {
    const twice = `${body}\n\n# 输出格式\n再加一句。`;
    assert.throws(
      () => applyEdits(twice, [{ find: '# 输出格式', replace: '# 格式' }], 't'),
      /出现 2 次/,
    );
  });

  it('find 就是整篇正文 ⇒ 拒（那是重写，直接交正文）', () => {
    assert.throws(() => applyEdits(body, [{ find: body, replace: '整篇新内容' }], 't'), /重写/);
  });

  it('后一条把前一条的产物覆盖掉 ⇒ 拒（两份声明自相矛盾）', () => {
    assert.throws(
      () =>
        applyEdits(
          body,
          [
            { find: '简洁。', replace: '简短。' },
            { find: '简短。', replace: '很简短。' },
          ],
          't',
        ),
      /自相矛盾/,
    );
  });

  it('应用后与原文一样 ⇒ 拒（没有改动就没有可验证的东西）', () => {
    assert.throws(() => applyEdits(body, [{ find: '简洁。', replace: '简洁。' }], 't'), /没有变化/);
  });
});

describe('区域定位 · 规则式，定位不到就说不知道', () => {
  const body = [
    '# 退款流程',
    '先核对订单状态。',
    '如果订单已支付，调用 issue_refund。',
    '',
    '# 语气',
    '保持礼貌。',
  ].join('\n');

  it('关键词来自引号里的原文，落在哪一行就指哪一行', () => {
    const regions = suggestedRegions(body, ['正文缺少 "issue_refund"']);
    assert.equal(regions.length, 1);
    assert.equal(regions[0]?.line, 3);
    assert.match(regions[0]?.text ?? '', /issue_refund/);
  });

  it('一个命中都没有 ⇒ 空数组（不许瞎指）', () => {
    assert.deepEqual(suggestedRegions(body, ['正文缺少 "汇率换算"']), []);
  });

  it('没有可抽的关键词时也返回空（通用词不是位置）', () => {
    assert.deepEqual(keywordsOf(['正文缺少内容']), []);
    assert.deepEqual(suggestedRegions(body, ['正文缺少内容']), []);
  });

  it('相邻命中合并成一个区域，不会三段全是同一节', () => {
    const regions = suggestedRegions(body, ['正文缺少 "退款流程"'], 3);
    assert.equal(regions.length, 1);
    // 命中行的上下文合并进来（第 2 行），但不越过区域边界去抢别的段
    assert.match(regions[0]?.text ?? '', /先核对订单状态/);
  });
});

describe('提案走 edits 时，落盘形态仍是全文', () => {
  const SHORT = '你是摘要器。读输入文字，输出恰好三条要点，每条不超过 30 字。';

  function project(): string {
    const root = mkdtempSync(join(tmpdir(), 'harness-edits-'));
    const w = (rel: string, text: string): void => {
      const p = join(root, rel);
      mkdirSync(join(p, '..'), { recursive: true });
      writeFileSync(p, text, 'utf8');
    };
    w('agents/main.md', '---\nname: main\nversion: 1\ndescription: 主 agent\n---\n你是执行者。\n');
    w('skills/s/SKILL.md', `---\nname: s\ndescription: 摘要器\n---\n${SHORT}\n`);
    w('evals/a.md', '---\nname: a\nexpect_contains: 结论\n---\n任务甲\n');
    return root;
  }

  const mode: FailureMode = {
    id: 'm1',
    kind: 'wrong_answer',
    signature: '正文缺少日期',
    count: 1,
    cases: ['a'],
    samples: [
      {
        case: 'a',
        failures: ['正文缺少 "截止日期"'],
        stopReason: 'end_turn',
        tokens: 20,
        iterations: 1,
        excerpt: '三条要点，没有日期',
        skills: [],
        subagents: [],
      },
    ],
    targets: [{ target: 'skill:s', cases: ['a'] }],
  };

  it('edits 被折算成新正文，patch.before 仍是原文', async () => {
    const root = project();
    const config = loadConfig(root);
    const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });
    const edits = JSON.stringify({
      edits: [
        {
          find: '输出恰好三条要点',
          replace: '输出恰好三条要点，每条附 YYYY-MM-DD 格式的截止日期',
        },
      ],
    });
    const out = await new LlmProposer(config).propose({
      modes: [mode],
      assets,
      config,
      client: scriptedClient([endTurn(edits)]),
    });
    assert.equal(out.proposals.length, 1, 'edits 形态不该被当成「不像正文」丢掉');
    const p = out.proposals[0];
    assert.equal(p?.patch.before.trim(), SHORT, 'before 必须是全文（乐观锁要比对它）');
    assert.match(p?.patch.after ?? '', /截止日期/, 'after 也要是全文');
    assert.ok((p?.patch.after ?? '').includes('你是摘要器'), '全文形态：开头那句必须还在');
  });

  it('定位不唯一 ⇒ 这一条被跳过，不是产出一条坏补丁', async () => {
    const root = project();
    const config = loadConfig(root);
    const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });
    const skips: string[] = [];
    const edits = JSON.stringify({ edits: [{ find: '条', replace: '项' }] });
    const out = await new LlmProposer(config, {
      onSkip: (_id, reason) => skips.push(reason),
    }).propose({ modes: [mode], assets, config, client: scriptedClient([endTurn(edits)]) });
    assert.equal(out.proposals.length, 0);
    assert.match(skips[0] ?? '', /出现 2 次|定位不唯一/);
  });
});
