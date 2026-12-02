import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { ModelClient } from '@migor/agentia';
import { discoverAssets } from '../../src/assets/discover.ts';
import type { AssetSet } from '../../src/assets/types.ts';
import { loadConfig } from '../../src/config/index.ts';
import { loadCaseFile, loadCaseFileExpanded, loadEvalCases } from '../../src/evals/case/load.ts';
import type { EvalCase } from '../../src/evals/types.ts';
import {
  assetsBeforeFix,
  draftCases,
  draftsDir,
  listDrafts,
  mergeAssertions,
  nextPhase,
  promoteDraft,
  renderDraft,
  resolveFix,
} from '../../src/rsi/case/draft.ts';
import { assertionsOf } from '../../src/rsi/case/draft-file.ts';
import { parseDraft, renderDraftPrompt } from '../../src/rsi/case/draft-prompt.ts';
import { appendJournal, journalPath } from '../../src/rsi/record/journal.ts';
import type { JournalEntry } from '../../src/rsi/types.ts';

/**
 * 自动产生判据（`rsi case draft`）。
 *
 * 这一块的纪律只有一条，但它是全部价值所在：**红绿双跑是唯一采纳判据**。
 * 起草这一步是模型写的，而模型会照着「修复前那次实际说了什么」写断言 —— 那种断言
 * 在修复前也成立，对这次修复毫无判别力。所以下面每一条拒绝路径都要被钉住：
 *
 * - 修复前就通过的用例：不花钱起草（它没抓住那次失败）；
 * - 草稿在修复前也绿：拒（抄了实际行为）；
 * - 草稿在修复后仍红：拒（写过头了，或这次修复没真解决）；
 * - 只有「修前必红、修后必绿」才落成 verified，promote 只认 verified。
 */

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const USAGE = {
  input_tokens: 10,
  output_tokens: 5,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
};

function message(text: string) {
  return {
    id: 'm',
    type: 'message' as const,
    role: 'assistant' as const,
    model: 'claude-opus-5',
    stop_reason: 'end_turn' as const,
    stop_sequence: null,
    content: [{ type: 'text' as const, text }],
    usage: USAGE,
  };
}

function systemText(system: unknown): string {
  if (typeof system === 'string') return system;
  if (!Array.isArray(system)) return '';
  return (system as { text?: string }[]).map((b) => b.text ?? '').join('\n');
}

/**
 * 一个「按 system 决定回什么」的假客户端。
 *
 * 起草器与主 agent 用同一个 client，所以按 system 分流：起草请求回断言，跑用例时
 * 回正文 —— 而正文是否含修复标记，决定了这条用例红还是绿。这正好复刻真实情形：
 * 修复改了正文 ⇒ 模型的输出随之改变。
 */
function client(
  draft: string,
  fixedMarker: string,
  fixedText = '已按流程处理：已退款，预计 3 天到账',
): ModelClient {
  return {
    messages: {
      stream(params: { system?: unknown }) {
        const sys = systemText(params.system);
        const text = sys.includes('断言起草人')
          ? draft
          : sys.includes(fixedMarker)
            ? fixedText
            : '正在处理中';
        return {
          on() {
            /* 测试不消费增量 */
          },
          async finalMessage() {
            return message(text);
          },
        };
      },
    },
  };
}

interface Fixture {
  readonly root: string;
  readonly assets: AssetSet;
  readonly config: ReturnType<typeof loadConfig>;
}

function fixture(
  opts: { caseExtra?: string; bodyAfter?: string; secondAgent?: boolean } = {},
): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'harness-draft-'));
  dirs.push(root);
  mkdirSync(join(root, 'agents'), { recursive: true });
  mkdirSync(join(root, 'skills'), { recursive: true });
  mkdirSync(join(root, 'evals'), { recursive: true });
  mkdirSync(join(root, 'tools'), { recursive: true });
  writeFileSync(
    join(root, 'agents', 'main.md'),
    [
      '---',
      'name: main',
      'version: 1',
      'description: 售后主 agent',
      'tools: [lookup_order]',
      '---',
      '',
      opts.bodyAfter ?? 'FIXED：先核对订单，再发起退款。',
    ].join('\n') + '\n',
    'utf8',
  );
  // `tools: [lookup_order]` 必须指向真的技能：装配期对 agent 的 tools 是静默过滤
  // 未知名字（H-8 现在在加载期就拒），夹具得先把工程做合法
  if (opts.secondAgent === true) {
    writeFileSync(
      join(root, 'agents', 'helper.md'),
      [
        '---',
        'name: helper',
        'version: 1',
        'description: 另一个 agent（让工程变成「多 agent」）',
        'businessTools: []',
        '---',
        '',
        '你是助手。',
        '',
      ].join('\n'),
      'utf8',
    );
  }
  writeFileSync(
    join(root, 'skills', 'lookup_order.md'),
    '---\nname: lookup_order\ndescription: 查订单\n---\n正文\n',
    'utf8',
  );
  writeFileSync(
    join(root, 'evals', 'bill01.md'),
    [
      '---',
      'name: bill01',
      // 缺省给一条「两版资产都成立」的断言：它让用例文件合法，同时保证
      // 「修复前就通过」那条路径可测（没有断言时加载器会直接拒）
      ...(opts.caseExtra === undefined ? ['expect_ok: true'] : [opts.caseExtra]),
      '---',
      '',
      '客户要退款 1701',
      '',
    ].join('\n'),
    'utf8',
  );
  const config = loadConfig(root);
  const assets = discoverAssets({
    skills: config.skillsDir,
    agents: config.agentsDir,
    tools: config.toolsDir,
  });
  return { root, assets, config };
}

function accepted(over: Partial<JournalEntry> = {}): JournalEntry {
  return {
    at: Date.now(),
    proposalId: 'p-1',
    status: 'accepted',
    target: 'agent:main',
    before: 'BROKEN：收到请求后直接回一句「处理中」。',
    after: 'FIXED：先核对订单，再发起退款。',
    reason: 'gate pass',
    assetsBefore: 'A',
    assetsAfter: 'B',
    ...over,
  };
}

function journal(f: Fixture, entries: readonly JournalEntry[]): void {
  for (const e of entries) appendJournal(f.config, e);
  assert.ok(existsSync(journalPath(f.config)));
}

describe('修复前的资产集', () => {
  it('正文退回 before，指纹重算（不是拿「当前资产」冒充起点）', () => {
    const f = fixture();
    const pre = assetsBeforeFix(f.assets, accepted());
    assert.equal(pre.agents[0]?.body, 'BROKEN：收到请求后直接回一句「处理中」。');
    assert.notEqual(pre.fingerprint, f.assets.fingerprint);
  });

  it('采纳之后同一条资产又被改过 ⇒ 拒绝猜起点', () => {
    const f = fixture({ bodyAfter: '又改了一版' });
    assert.throws(() => assetsBeforeFix(f.assets, accepted()), /又被改过/);
  });

  it('frontmatter 旋钮也一起退回（description 变了同样是这次修复的一部分）', () => {
    const f = fixture();
    const entry = accepted({
      settings: { description: '售后主 agent（新）' },
      settingsBefore: { description: '售后主 agent' },
    });
    const withNewDesc = {
      ...f.assets,
      agents: f.assets.agents.map((a) => ({ ...a, description: '售后主 agent（新）' })),
    };
    const pre = assetsBeforeFix(withNewDesc, entry);
    assert.equal(pre.agents[0]?.description, '售后主 agent');
  });
});

describe('找到这次修复', () => {
  it('缺省取最近一条仍生效的采纳（被回滚的不算）', () => {
    const f = fixture();
    journal(f, [accepted({ proposalId: 'p-old' }), accepted({ proposalId: 'p-new' })]);
    assert.equal(resolveFix(f.config).proposalId, 'p-new');
  });

  it('--from 指定时必须是仍生效的那条', () => {
    const f = fixture();
    journal(f, [accepted({ proposalId: 'p-1' })]);
    assert.equal(resolveFix(f.config, 'p-1').proposalId, 'p-1');
    assert.throws(() => resolveFix(f.config, 'nope'), /不是一条仍生效的采纳/);
  });

  it('journal 空时给出下一步（先跑一轮），而不是一个空引用错', () => {
    const f = fixture();
    assert.throws(() => resolveFix(f.config), /先跑一轮 RSI/);
  });
});

describe('起草结果的解析', () => {
  it('断言行 + 理由', () => {
    const p = parseDraft(
      'expect_contains: 已退款\nexpect_tool_args: issue_refund:1701\n---\n因为修复前只回了「处理中」',
      's',
    );
    assert.deepEqual(p?.lines, ['expect_contains: 已退款', 'expect_tool_args: issue_refund:1701']);
    assert.match(p?.rationale ?? '', /修复前只回了/);
  });

  it('NONE ⇒ null（模型说写不出，不是错误）', () => {
    assert.equal(parseDraft('NONE', 's'), null);
  });

  it('混进非断言行 ⇒ 炸（被丢掉的那几行里可能正有一条它以为生效的断言）', () => {
    assert.throws(() => parseDraft('这是一条断言：\nexpect_contains: x', 's'), /格式不对/);
  });

  it('一条 expect_* 都没有 ⇒ 炸', () => {
    assert.throws(() => parseDraft('我觉得可以加一条', 's'), /没有任何 expect_\*/);
  });
});

describe('断言并集：一条都不能丢', () => {
  it('原断言保留、新断言追加、重复的不重复写', () => {
    const merged = mergeAssertions({ contains: ['已退款'], tools: ['issue_refund'] }, [
      'expect_contains: 已退款',
      'expect_tool_args: issue_refund:1701',
    ]);
    assert.deepEqual(merged.expect_contains, ['已退款']);
    assert.deepEqual(merged.expect_tools, ['issue_refund']);
    assert.deepEqual(merged.expect_tool_args, ['issue_refund:1701']);
  });

  it('两条 matches 合并成一条 OR 正则（模型常把「任一即可」写成两行）', () => {
    const merged = mergeAssertions({ matches: '^a' }, ['expect_matches: ^b']);
    assert.deepEqual(merged.expect_matches, ['(?:^a)|(?:^b)']);
    // 合并结果要能直接当正则用：`^a` 与 `^b` 各自仍然成立
    const re = new RegExp(merged.expect_matches?.[0] ?? '');
    assert.equal(re.test('a1'), true);
    assert.equal(re.test('b1'), true);
    assert.equal(re.test('c1'), false);
  });

  it('expect_ok 写两条 ⇒ 仍拒（它不是「或」的关系）', () => {
    assert.throws(() => mergeAssertions({ ok: true }, ['expect_ok: false']), /标量字段/);
  });

  it('没有冒号的断言是写错了', () => {
    assert.throws(() => mergeAssertions({}, ['expect_contains 已退款']), /没有冒号/);
  });
});

describe('草稿文件的两种形态', () => {
  const base = (extra: Partial<EvalCase> = {}): EvalCase => ({
    name: 'bill01',
    task: '客户要退款 1701',
    expect: { contains: ['已退款'] },
    path: '/x/bill01.md',
    ...extra,
  });

  it('红绿跑用的那份只含新断言（判别力必须由新断言自己成立）', () => {
    const text = renderDraft(base(), ['expect_tool_args: issue_refund:1701'], { split: false });
    assert.match(text, /name: bill01--strict/);
    assert.match(text, /expect_tool_args: issue_refund:1701/);
    assert.doesNotMatch(text, /expect_contains/, '原有的断言不参与红绿判定');
    assert.doesNotMatch(text, /split: holdout/);
  });

  it('提升后的那份是并集 + 留出集 + 批次号', () => {
    const text = renderDraft(
      base({ route: 'billing', tags: ['售后'] }),
      ['expect_tool_args: issue_refund:1701'],
      {
        split: true,
        phase: 3,
      },
    );
    assert.match(text, /split: holdout/);
    assert.match(text, /phase: 3/);
    assert.match(text, /route: billing/);
    assert.match(text, /expect_contains: 已退款/);
    assert.match(text, /expect_tool_args: issue_refund:1701/);
  });

  it('多值断言写成块数组（行内数组按逗号切，而结论里常有逗号）', () => {
    const text = renderDraft(base({ expect: { contains: ['已退款', '预计 3 天'] } }), [], {
      split: true,
      phase: 1,
    });
    assert.match(text, /expect_contains:\n {2}- 已退款\n {2}- 预计 3 天/);
  });

  it('多轮用例的后续轮次原样带过去', () => {
    const text = renderDraft(base({ followUps: ['那到底退不退？'] }), [], { split: false });
    assert.match(text, /<!-- turn -->/);
    assert.match(text, /那到底退不退？/);
  });
});

describe('批次号', () => {
  it('取已有留出集的最大 phase + 1；没有分期就从 1 开始', () => {
    const f = fixture();
    assert.equal(nextPhase(f.config), 1);
    writeFileSync(
      join(f.config.evalsDir, 'hold.md'),
      [
        '---',
        'name: hold',
        'split: holdout',
        'phase: 4',
        'expect_ok: true',
        '---',
        '',
        't',
        '',
      ].join('\n'),
      'utf8',
    );
    assert.equal(nextPhase(f.config), 5);
  });
});

describe('端到端：红绿双跑决定一切', () => {
  async function draft(
    f: Fixture,
    draftText: string,
    fixedText?: string,
    agent?: string,
  ): Promise<Awaited<ReturnType<typeof draftCases>>> {
    journal(f, [accepted()]);
    return draftCases({
      config: f.config,
      assets: f.assets,
      cases: ['bill01'],
      ...(agent !== undefined ? { agent } : {}),
      client: client(draftText, 'FIXED', fixedText),
    });
  }

  it('修前必红、修后必绿 ⇒ verified，并写下 sidecar', async () => {
    const f = fixture({ caseExtra: 'expect_contains: 已退款' });
    const r = await draft(
      f,
      'expect_contains: 预计 3 天到账\n---\n修复前只回「处理中」，没有退款时限',
    );
    const o = r.outcomes[0];
    assert.equal(o?.status, 'verified', o?.note);
    assert.equal(o?.red?.passed, 0, '修复前必须红');
    assert.equal(o?.green?.passed, 1, '修复后必须绿');
    const side = JSON.parse(readFileSync(`${o?.path ?? ''}`.replace(/\.md$/, '.json'), 'utf8'));
    assert.equal(side.status, 'verified');
    // 留下的文件是并集形态
    const promoted = loadCaseFile(o?.path ?? '');
    assert.equal(promoted.name, 'bill01--strict');
    assert.equal(promoted.split, 'holdout');
    assert.deepEqual(
      promoted.expect.contains,
      ['已退款', '预计 3 天到账'],
      '原断言保留 + 新断言追加',
    );
  });

  it('草稿在修复前也成立 ⇒ rejected（抄了实际行为）', async () => {
    // 原用例在修复前是红的（缺「已退款」），而草稿写的是「处理中」—— 那条在修复前就成立
    const f = fixture({ caseExtra: 'expect_contains: 已退款' });
    const r = await draft(f, 'expect_contains: 处理中\n---\n它当时说了处理中');
    assert.equal(r.outcomes[0]?.status, 'rejected');
    assert.match(r.outcomes[0]?.note ?? '', /修复前就通过/);
  });

  it('原断言在修复后仍不成立 ⇒ rejected（绿跑验的是并集，不是只验新断言）', async () => {
    // 原断言「已退款」在修复后依然不成立，而新断言「核对订单」成立。
    // 旧实现只把**新断言**拿去绿跑 ⇒ verified ⇒ 提升后的用例立刻变红，而账本写着
    // 「已验证」—— 下一个人只会以为「这条修复后来退化了」。H-5
    //
    // 修复后的正文必须**含新断言、不含原断言**，否则测的就不是并集：
    // 缺省的固定正文「已退款，预计 3 天到账」两条都满足不了这个形状
    const f = fixture({ caseExtra: 'expect_contains: 已退款' });
    const r = await draft(
      f,
      'expect_contains: 核对订单\n---\n它现在会先核对订单',
      '已按流程处理：已核对订单，正在退款',
    );
    const o = r.outcomes[0];
    assert.equal(o?.status, 'rejected');
    assert.equal(o?.blame, 'regression', '原断言挂了 ≠ 断言写过头：这是修复的问题');
    assert.match(o?.note ?? '', /不是断言的问题/);
    // 被拒的草稿留回「只有新断言」的形态：人要改的是那几条
    assert.deepEqual(loadCaseFile(r.outcomes[0]?.path ?? '').expect.contains, ['核对订单']);
  });

  it('草稿在修复后仍红 ⇒ rejected（断言写过了）', async () => {
    const f = fixture({ caseExtra: 'expect_contains: 已退款' });
    const r = await draft(f, 'expect_contains: 已经给你打了 500 块\n---\n猜的');
    const o = r.outcomes[0];
    assert.equal(o?.status, 'rejected');
    assert.equal(o?.blame, 'assertion');
    assert.match(o?.note ?? '', /新断言在修复后仍不成立/);
  });

  it('原用例在修复前就通过 ⇒ 不调模型（它没抓住那次失败）', async () => {
    const f = fixture(); // bill01 只有 expect_ok: true ⇒ 两版资产都过
    const r = await draft(f, 'expect_contains: 已退款\n---\nx');
    assert.equal(r.outcomes[0]?.status, 'skipped');
    assert.match(r.outcomes[0]?.note ?? '', /修复前就通过/);
    assert.equal(listDrafts(f.config).length, 0, '跳过时不留下任何草稿');
  });

  it('多 agent 工程：不带 --agent 就拒，带了才跑（runSuite 的口径）', async () => {
    // `examples/rsi-relay` 实测：三个 agent 的工程里 `rsi case draft` 整个用不了 ——
    // `runSuite` 拒绝「多 agent 未指定」，而 draft 没把 --agent 透传下去。
    // 判据不是「报错文本」，是「带了能跑通、不带明确拒绝」这两端都在
    const f = fixture({ caseExtra: 'expect_contains: 已退款', secondAgent: true });
    await assert.rejects(
      () => draft(f, 'expect_contains: 预计 3 天到账\n---\nx'),
      /必须用 --agent 指定/,
    );
    // 同一份夹具补上 agent 就能跑：拒绝不是「工程不可用」，只是缺一个选择
    journal(f, [accepted({ proposalId: 'p-2' })]);
    const r = await draftCases({
      config: f.config,
      assets: f.assets,
      cases: ['bill01'],
      agent: 'main',
      client: client('expect_contains: 预计 3 天到账\n---\nx', 'FIXED'),
    });
    assert.equal(r.outcomes[0]?.status, 'verified', r.outcomes[0]?.note);
  });

  it('模型输出跑偏 ⇒ 这一条 rejected，整批不崩', async () => {
    const f = fixture({ caseExtra: 'expect_contains: 已退款' });
    const r = await draft(f, '我觉得应该加一条断言\n---\nx');
    assert.equal(r.outcomes[0]?.status, 'rejected');
    assert.match(r.outcomes[0]?.note ?? '', /起草结果不可用/);
  });
});

describe('提升进留出集', () => {
  function verifiedDraft(f: Fixture, status = 'verified'): string {
    const dir = draftsDir(f.config);
    mkdirSync(dir, { recursive: true });
    const md = join(dir, 'bill01--strict.md');
    writeFileSync(
      md,
      [
        '---',
        'name: bill01--strict',
        'split: holdout',
        'phase: 1',
        'expect_contains: 已退款',
        '---',
        '',
        't',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      md.replace(/\.md$/, '.json'),
      JSON.stringify({
        case: 'bill01--strict',
        status,
        note: status === 'verified' ? '红绿成立' : '修前就通过',
        from: 'p-1',
        target: 'agent:main',
        assertions: ['expect_contains: 已退款'],
        rationale: 'r',
        red: { samples: 1, passed: 0, failures: [] },
        green: { samples: 1, passed: 1, failures: [] },
        at: new Date().toISOString(),
      }),
      'utf8',
    );
    return md;
  }

  it('只认 verified：没验过的不许进判定集', () => {
    const f = fixture();
    verifiedDraft(f, 'rejected');
    assert.throws(() => promoteDraft(f.config, 'bill01--strict'), /没通过红绿双跑/);
  });

  it('verified 的移进 evals/，sidecar 删掉，批次号带出来', () => {
    const f = fixture();
    verifiedDraft(f);
    const r = promoteDraft(f.config, 'bill01--strict');
    assert.equal(r.phase, 1);
    assert.ok(existsSync(join(f.config.evalsDir, 'bill01--strict.md')));
    assert.equal(existsSync(join(draftsDir(f.config), 'bill01--strict.json')), false);
    assert.equal(existsSync(join(draftsDir(f.config), 'bill01--strict.md')), false);
    const names = loadEvalCases(f.config.evalsDir).map((c) => c.name);
    assert.ok(names.includes('bill01--strict'), '提升之后它真的进了判定集');
  });

  it('同名已存在 ⇒ 拒绝覆盖（判定集不是草稿箱）', () => {
    const f = fixture();
    verifiedDraft(f);
    writeFileSync(join(f.config.evalsDir, 'bill01--strict.md'), 'x', 'utf8');
    assert.throws(() => promoteDraft(f.config, 'bill01--strict'), /已存在/);
  });
});

/**
 * 批量起草（C1）、去重（C3）、判据形状（C4）。
 *
 * 三件事共同回答一个判据：「自动产生判据」这一步是不是**机器自己做完**的。
 * 一次一条、不管重复、只会写 `expect_contains`，三条都会让「判据」这件事停在
 * 「有人盯着」的阶段 —— 而它恰恰是 RSI 最该自己长的那一半。
 */
describe('批量 / 去重 / 判据形状', () => {
  /** 往夹具里加一条用例（任务文本必须互不相同，否则去重会先把它们拦下来） */
  function addCase(
    f: Fixture,
    name: string,
    task: string,
    extra = 'expect_contains: 已退款',
  ): void {
    writeFileSync(
      join(f.config.evalsDir, `${name}.md`),
      ['---', `name: ${name}`, extra, '---', '', task, ''].join('\n'),
      'utf8',
    );
  }

  const draftText = 'expect_contains: 预计 3 天到账\n---\n修复前只回「处理中」，没有退款时限';

  it('一次 --mode 起草：一条修复前就绿只影响它自己，另外两条仍 verified', async () => {
    const f = fixture({ caseExtra: 'expect_contains: 已退款' });
    addCase(f, 'bill02', '客户要退款 1702');
    addCase(f, 'bill03', '客户要退款 1703');
    addCase(f, 'bill04', '客户要退款 1704', 'expect_ok: true'); // 修复前就通过
    journal(f, [accepted()]);
    const r = await draftCases({
      config: f.config,
      assets: f.assets,
      cases: ['bill01', 'bill02', 'bill03', 'bill04'],
      client: client(draftText, 'FIXED'),
      kind: 'wrong_answer',
    });
    const status = r.outcomes.map((o) => [o.case, o.status]);
    assert.deepEqual(status, [
      ['bill01', 'verified'],
      ['bill02', 'verified'],
      ['bill03', 'verified'],
      ['bill04', 'skipped'],
    ]);
    // 逐条独立：一条被跳过不影响别人留下草稿
    assert.equal(listDrafts(f.config).length, 3);
  });

  it('同一场景已有另一条用例在测 ⇒ 拒，并点名是谁覆盖的（不花模型调用）', async () => {
    const f = fixture({ caseExtra: 'expect_contains: 已退款' });
    // 与 bill01 的任务文本完全相同（只是空白不同，归一化后同一个指纹）
    addCase(f, 'dup01', '  客户要退款   1701 ');
    journal(f, [accepted()]);
    const r = await draftCases({
      config: f.config,
      assets: f.assets,
      cases: ['dup01'],
      client: client(draftText, 'FIXED'),
    });
    assert.equal(r.outcomes[0]?.status, 'rejected');
    assert.match(r.outcomes[0]?.note ?? '', /已被 bill01 覆盖/);
    assert.equal(listDrafts(f.config).length, 0, '被拒的重复项不留下草稿');
  });

  it('草稿里的断言全都已经在用例里 ⇒ 拒（没有新增判别力）', async () => {
    const f = fixture({ caseExtra: 'expect_contains: 已退款' });
    journal(f, [accepted()]);
    const r = await draftCases({
      config: f.config,
      assets: f.assets,
      cases: ['bill01'],
      client: client('expect_contains: 已退款\n---\n原样抄了一遍', 'FIXED'),
    });
    assert.equal(r.outcomes[0]?.status, 'rejected');
    assert.match(r.outcomes[0]?.note ?? '', /已经有了/);
  });

  it('omission 只写文本包含 ⇒ 拒，并说清该写状态断言', async () => {
    const f = fixture({ caseExtra: 'expect_contains: 已退款' });
    journal(f, [accepted()]);
    const r = await draftCases({
      config: f.config,
      assets: f.assets,
      cases: ['bill01'],
      client: client(draftText, 'FIXED'),
      kind: 'omission',
    });
    assert.equal(r.outcomes[0]?.status, 'rejected');
    assert.match(r.outcomes[0]?.note ?? '', /状态断言/);
    assert.match(r.outcomes[0]?.note ?? '', /expect_effects/);
  });

  it('起草提示词按类目给模板；不知道类目就不给（宁可不说，也不瞎指）', () => {
    const evalCase: EvalCase = {
      name: 'b02',
      task: '把这单退了',
      expect: { contains: ['已退款'] },
      path: '/x/b02.md',
    };
    const facts = {
      evalCase,
      redFailures: ['外部状态 "invoices.INV-1002.status" 是 unpaid，期望 paid'],
      redExcerpt: '已为您办理',
      target: 'agent:main',
      fixBefore: 'a',
      fixAfter: 'b',
      toolkit: [],
    };
    assert.match(renderDraftPrompt({ ...facts, kind: 'omission' }), /expect_effects/);
    assert.match(renderDraftPrompt({ ...facts, kind: 'omission' }), /这类失败的判据形状/);
    assert.doesNotMatch(renderDraftPrompt(facts), /这类失败的判据形状/);
  });

  it('sidecar 记下断言类型分布（这一批是不是只会写 contains）', async () => {
    const f = fixture({ caseExtra: 'expect_contains: 已退款' });
    journal(f, [accepted()]);
    const r = await draftCases({
      config: f.config,
      assets: f.assets,
      cases: ['bill01'],
      client: client(draftText, 'FIXED'),
    });
    assert.equal(r.outcomes[0]?.status, 'verified');
    const side = JSON.parse(
      readFileSync(`${r.outcomes[0]?.path ?? ''}`.replace(/\.md$/, '.json'), 'utf8'),
    );
    assert.deepEqual(side.assertionKinds, { contains: 1 });
  });
});

/**
 * 参数化用例（`variants`）的起草（C2）。
 *
 * 与普通用例的差别只有三处，三条都要被钉住：
 * 1. 断言写回**模板**（行没有自己的文件），所以草稿名是 `<模板>--strict`；
 * 2. 红跑只跑**出事的那一行**（判别力由它承担），绿跑跑**全部行**（模板断言对每行生效）；
 * 3. 把这一行的具体值写死 ⇒ 拒 —— 那种断言在这一行上红绿都对，换一行就永远红。
 */
function variantFixture(): Fixture {
  const f = fixture({ caseExtra: 'expect_contains: 已退款' });
  writeFileSync(
    join(f.root, 'evals', 'refund.csv'),
    ['id,amount', '1701,10', '1702,20', ''].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(f.root, 'evals', 'refund.md'),
    [
      '---',
      'name: refund',
      'variants: refund.csv',
      'expect_contains: 已退款',
      '---',
      '',
      '请处理订单 {{id}} 的退款，金额 {{amount}}',
      '',
    ].join('\n'),
    'utf8',
  );
  return f;
}

describe('参数化用例：模板身份与逐行判定', () => {
  it('展开出来的每一行都带模板身份（草稿要写回模板，不能写到行上）', () => {
    const f = variantFixture();
    const rows = loadEvalCases(f.config.evalsDir).filter((c) => c.template !== undefined);
    assert.deepEqual(
      rows.map((c) => [c.name, c.template?.name, c.template?.key]),
      [
        ['refund[1701]', 'refund', '1701'],
        ['refund[1702]', 'refund', '1702'],
      ],
    );
    assert.equal(rows[0]?.task, '请处理订单 1701 的退款，金额 10');
  });

  it('红跑一行、绿跑全部行 ⇒ verified；草稿带 variants 且能展开', async () => {
    const f = variantFixture();
    journal(f, [accepted()]);
    const r = await draftCases({
      config: f.config,
      assets: f.assets,
      cases: ['refund[1701]'],
      kind: 'wrong_answer',
      client: client('expect_contains: 预计 3 天到账\n---\n修复前只回「处理中」', 'FIXED'),
    });
    const o = r.outcomes[0];
    assert.equal(o?.status, 'verified', o?.note);
    assert.equal(o?.red?.samples, 1, '红跑只跑出事的那一行');
    assert.equal(o?.green?.samples, 2, '绿跑跑全部数据行');
    assert.equal(o?.green?.passed, 2);
    assert.match(o?.note ?? '', /参数化模板 refund：红跑 1 行，绿跑全部 2 行/);
    // 落盘的草稿是模板形态：带 variants，展开后两行同名不同主键
    const draftRows = loadCaseFileExpanded(o?.path ?? '');
    assert.deepEqual(
      draftRows.map((c) => c.name),
      ['refund--strict[1701]', 'refund--strict[1702]'],
    );
    assert.match(readFileSync(o?.path ?? '', 'utf8'), /^variants: .*refund\.csv$/m);
  });

  it('把这一行的具体值写死 ⇒ 自动换成 {{列名}} 续跑，而不是整份拒', async () => {
    // 拒绝并给出正确改法是上一版的行为，但它白花一次模型调用：替换是确定性的，
    // `orders.1701.status` 与 `orders.{{id}}.status` 在这一行上完全等价
    const f = variantFixture();
    journal(f, [accepted()]);
    const r = await draftCases({
      config: f.config,
      assets: f.assets,
      cases: ['refund[1701]'],
      client: client('expect_effects: orders.1701.status=refunded\n---\n按这一单写的', 'FIXED'),
    });
    assert.deepEqual(
      r.outcomes[0]?.assertions,
      ['expect_effects: orders.{{id}}.status=refunded'],
      '断言要落成模板形态，否则换一行就永远红',
    );
    // 这个夹具没有工具桩，effects 断言无法判定 ⇒ 起草应当说清原因后收手，而不是抛异常中断整批
    assert.equal(r.outcomes[0]?.status, 'rejected');
    assert.match(r.outcomes[0]?.note ?? '', /工具桩/);
  });

  it('同一模板的两行一起起草 ⇒ 只花一次钱，第二行说清为什么跳过', async () => {
    const f = variantFixture();
    journal(f, [accepted()]);
    const r = await draftCases({
      config: f.config,
      assets: f.assets,
      cases: ['refund[1701]', 'refund[1702]'],
      kind: 'wrong_answer',
      client: client('expect_contains: 预计 3 天到账\n---\n同一份断言对两行都成立', 'FIXED'),
    });
    assert.equal(r.outcomes[0]?.status, 'verified', r.outcomes[0]?.note);
    assert.equal(r.outcomes[1]?.status, 'skipped');
    assert.match(r.outcomes[1]?.note ?? '', /断言写在模板里/);
  });

  it('绿跑里有任何一行不通过 ⇒ rejected（模板断言对每行都生效）', async () => {
    const f = variantFixture();
    journal(f, [accepted()]);
    const r = await draftCases({
      config: f.config,
      assets: f.assets,
      cases: ['refund[1701]'],
      kind: 'wrong_answer',
      // 假端点看**任务文本**决定回什么：1702 那单仍在「处理中」⇒ 绿跑必须红
      client: {
        messages: {
          stream(params: { system?: unknown; messages?: unknown }) {
            const sys = systemText(params.system);
            const said = JSON.stringify(params.messages ?? '');
            const text = sys.includes('断言起草人')
              ? 'expect_contains: 预计 3 天到账\n---\nx'
              : sys.includes('FIXED') && !said.includes('1702')
                ? '已按流程处理：已退款，预计 3 天到账'
                : '正在处理中';
            return {
              on() {
                /* 不消费增量 */
              },
              async finalMessage() {
                return message(text);
              },
            };
          },
        },
      },
    });
    assert.equal(r.outcomes[0]?.status, 'rejected');
    // 一行过一行不过 = 断言不普适（改断言），不是采样不稳（重跑）
    assert.equal(r.outcomes[0]?.stability, 'partial');
    assert.match(r.outcomes[0]?.note ?? '', /不普适/);
    assert.match(r.outcomes[0]?.green?.failures[0] ?? '', /\[1702\]/, '失败描述要点名是哪一行');
  });

  it('提升之后 variants 改回相对路径（那份文件要进仓库，不能带本机绝对路径）', async () => {
    const f = variantFixture();
    journal(f, [accepted()]);
    const r = await draftCases({
      config: f.config,
      assets: f.assets,
      cases: ['refund[1701]'],
      kind: 'wrong_answer',
      client: client('expect_contains: 预计 3 天到账\n---\nx', 'FIXED'),
    });
    assert.equal(r.outcomes[0]?.status, 'verified', r.outcomes[0]?.note);
    const promoted = promoteDraft(f.config, 'refund--strict');
    const text = readFileSync(promoted.to, 'utf8');
    assert.match(text, /^variants: refund\.csv$/m);
    assert.match(text, /^phase: 1$/m);
    assert.ok(!text.includes(f.root), '不许把本机绝对路径写进用例文件');
    const names = loadEvalCases(f.config.evalsDir)
      .filter((c) => c.template !== undefined)
      .map((c) => c.name);
    assert.ok(names.includes('refund--strict[1702]'), '提升后的模板照常展开');
  });
});

describe('断言渲染：必须能被加载器读回来', () => {
  it('tool_counts 用冒号（等号格式会让草稿在解析期整份被拒）', () => {
    const out = assertionsOf({ toolCounts: { approve_expense: 0, expense_policy: 1 } });
    assert.deepEqual(out.expect_tool_counts, ['approve_expense:0', 'expense_policy:1']);
  });
});
