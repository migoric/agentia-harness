import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { discoverAssets } from '../../src/assets/discover.ts';
import { entryPointNote } from '../../src/cli/commands/run.ts';
import { preflightRefusal } from '../../src/cli/remote/remote-stage.ts';
import { loadConfig } from '../../src/config/index.ts';
import type { PreflightRow } from '../../src/rsi/verify/remote.ts';
import { listReports } from '../../src/store/read/reports.ts';
import { runCli as run } from '../support/cli.ts';
import { startFakeEndpoint } from '../support/fake-endpoint.ts';

/**
 * CLI 端到端：用真实子进程跑，断言**退出码**。
 *
 * 退出码是这个工具对 CI 的契约（`lock --check` 靠它拦「偷偷改提示词」），
 * 用函数内调用测不出「process.exitCode 有没有设对」。
 */

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'harness-cli-'));
}

describe('harness init', () => {
  it('生成可用的最小工程，且不覆盖已有文件', () => {
    const dir = tmp();
    const first = run(['init'], dir);
    assert.equal(first.code, 0, first.out);
    for (const f of [
      'harness.config.json',
      'agents/main.md',
      'skills/example/SKILL.md',
      'evals/example.md',
    ]) {
      assert.ok(existsSync(join(dir, f)), `应生成 ${f}`);
    }

    // 再跑一次：跳过而不是覆盖
    writeFileSync(join(dir, 'agents/main.md'), '---\ndescription: 改过\n---\n正文\n', 'utf8');
    const second = run(['init'], dir);
    assert.equal(second.code, 0);
    assert.match(second.out, /跳过已存在: agents\/main\.md/);
    assert.match(readFileSync(join(dir, 'agents/main.md'), 'utf8'), /改过/);
  });
});

describe('harness lock', () => {
  it('写锁后用 --check 通过；改资产后 --check 失败', () => {
    const dir = tmp();
    run(['init'], dir);

    const write = run(['lock'], dir);
    assert.equal(write.code, 0, write.out);
    assert.ok(existsSync(join(dir, 'harness.lock.json')));

    const clean = run(['lock', '--check'], dir);
    assert.equal(clean.code, 0, clean.out);
    assert.match(clean.out, /资产与锁一致/);

    // 偷偷改一个字（模拟「手改提示词没重新锁」）
    const skill = join(dir, 'skills/example/SKILL.md');
    writeFileSync(skill, `${readFileSync(skill, 'utf8')}\n多出来的一行\n`, 'utf8');

    const dirty = run(['lock', '--check'], dir);
    assert.equal(dirty.code, 1, '资产变了，--check 必须非 0');
    assert.match(dirty.out, /变更 1/);
  });
});

describe('harness run', () => {
  /**
   * 失败时**必须**说出原因。
   *
   * 这条测的是真实回归：`run` 失败时 `text` 是空的、状态行只有一个 `[error]` 词，
   * 于是整个输出是一行没有任何信息的红字，而 `error.message`（含 HTTP 码与上游原话）
   * 只存在于 `--json` 里 —— 不写脚本的人永远看不到。
   */
  it('失败时把上游原因打到 stderr，而不是只留一行状态', async () => {
    const dir = tmp();
    run(['init'], dir);
    const fake = await startFakeEndpoint(['--fail-first', '99']);
    try {
      const r = run(['run', '说一句话'], dir, {
        ANTHROPIC_BASE_URL: fake.url,
        ANTHROPIC_API_KEY: 'fake',
      });
      assert.equal(r.code, 1, r.out);
      assert.match(r.err, /错误：/, `stderr 应带上失败原因，实际：${r.err}`);
      // 上游原话要能看见（假端点的 500 报文里写着 injected 500）
      assert.match(r.err, /injected 500/, `应摘出上游报文，实际：${r.err}`);
      // 配了端点还 500：不该被劝去「配 endpoint」
      assert.doesNotMatch(r.err, /没有配 `endpoint`/);
    } finally {
      fake.stop();
    }
  });
});

describe('harness eval', () => {
  it('没有用例时报错得体（退出码 1，不是栈崩）', () => {
    const dir = tmp();
    run(['init'], dir);
    // 拿掉唯一用例
    rmSync(join(dir, 'evals/example.md'));

    const r = run(['eval'], dir);
    // 2 = 配置/用法错（没评测集是工程没配好），与「跑了但没达标」的 1 分开
    assert.equal(r.code, 2);
    assert.match(r.out, /没有用例/);
    assert.doesNotMatch(r.out, /at Object\.<anonymous>/);
  });

  it('--save 不带值 ⇒ 写进看板读的那个目录（两侧不再靠人肉对齐）', async () => {
    const dir = tmp();
    run(['init'], dir);
    const fake = await startFakeEndpoint();
    try {
      const r = run(['eval', '--save'], dir, {
        ANTHROPIC_BASE_URL: fake.url,
        ANTHROPIC_API_KEY: 'fake',
      });
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /报告已写入 \.workspace\/reports\//, r.out);

      const files = readdirSync(join(dir, '.workspace', 'reports')).filter((f) =>
        f.endsWith('.json'),
      );
      assert.equal(files.length, 1, `目录里应只有一份报告，实际 ${files.join(',')}`);

      // 真正的判据是**读侧也看得见**：写侧自说自话写到别处，症状正是「看板 0 份报告」
      const listed = listReports(loadConfig(dir));
      assert.equal(listed.reports.length, 1, JSON.stringify(listed));
      assert.equal(listed.invalid.length, 0);
      assert.ok((listed.reports[0]?.total ?? 0) > 0);
    } finally {
      fake.stop();
    }
  });

  it('--save 带值 ⇒ 用户给的路径说了算（默认目录不掺和）', async () => {
    const dir = tmp();
    run(['init'], dir);
    const fake = await startFakeEndpoint();
    try {
      const r = run(['eval', '--save', 'out/mine.json'], dir, {
        ANTHROPIC_BASE_URL: fake.url,
        ANTHROPIC_API_KEY: 'fake',
      });
      assert.equal(r.code, 0, r.out);
      assert.ok(existsSync(join(dir, 'out/mine.json')), r.out);
      assert.equal(existsSync(join(dir, '.workspace', 'reports')), false, '不该顺手写两份');
    } finally {
      fake.stop();
    }
  });
});

describe('用法错误', () => {
  it('未知命令退出码 2 并打帮助', () => {
    const r = run(['nope'], tmp());
    assert.equal(r.code, 2);
    assert.match(r.out, /未知命令/);
  });

  it('run 缺任务描述时给出用法（退出码 2：用法错，不是「跑了没达标」）', () => {
    const dir = tmp();
    run(['init'], dir);
    const r = run(['run'], dir);
    assert.equal(r.code, 2, '1 会让 CI 把「漏了参数」读成「评测失败」');
    assert.match(r.out, /run 需要任务描述/);
  });
});

describe('harness patch（L2）', () => {
  const DIFF = [
    '--- a/calc.ts',
    '+++ b/calc.ts',
    '@@ -1 +1 @@',
    '-export const sum = (a: number, b: number) => a + b;',
    '+export const sum = (a: number, b: number) => a + b + 1;',
    '',
  ].join('\n');

  function gitRepo(): string {
    const dir = tmp();
    const git = (args: string[]): void => {
      execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
    };
    git(['init', '-q']);
    git(['config', 'user.email', 'harness@test']);
    git(['config', 'user.name', 'harness']);
    writeFileSync(
      join(dir, 'calc.ts'),
      'export const sum = (a: number, b: number) => a + b;\n',
      'utf8',
    );
    writeFileSync(join(dir, '.gitignore'), '.workspace\n', 'utf8');
    writeFileSync(join(dir, 'change.diff'), DIFF, 'utf8');
    git(['add', '-A']);
    git(['commit', '-qm', 'init']);
    return dir;
  }

  it('缺省只验证不落盘；--yes 才落盘；--revert 逐字回滚', () => {
    const dir = gitRepo();
    const original = readFileSync(join(dir, 'calc.ts'), 'utf8');
    const verify = 'node -e process.exit(0)';

    const check = run(['patch', 'change.diff', '--verify', verify], dir);
    assert.equal(check.code, 0, check.out);
    assert.match(check.out, /未落盘/);
    assert.equal(readFileSync(join(dir, 'calc.ts'), 'utf8'), original);

    const apply = run(['patch', 'change.diff', '--verify', verify, '--yes'], dir);
    assert.equal(apply.code, 0, apply.out);
    assert.match(readFileSync(join(dir, 'calc.ts'), 'utf8'), /a \+ b \+ 1/);

    const back = run(['patch', '--revert'], dir);
    assert.equal(back.code, 0, back.out);
    assert.equal(readFileSync(join(dir, 'calc.ts'), 'utf8'), original);
  });

  it('验证失败退出码 1，并且一个字都不写', () => {
    const dir = gitRepo();
    const original = readFileSync(join(dir, 'calc.ts'), 'utf8');
    const r = run(['patch', 'change.diff', '--verify', 'node -e process.exit(3)', '--yes'], dir);

    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /BLOCK/);
    assert.equal(readFileSync(join(dir, 'calc.ts'), 'utf8'), original);
  });

  it('删除补丁：退出码 2（用法错）且文件一个字都没动', () => {
    const dir = gitRepo();
    const original = readFileSync(join(dir, 'calc.ts'), 'utf8');
    writeFileSync(
      join(dir, 'del.diff'),
      `--- a/calc.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-${original.trimEnd()}\n`,
      'utf8',
    );
    const r = run(['patch', 'del.diff'], dir);

    assert.equal(r.code, 2, `补丁不合规是用法错，不是「跑了没达标」：\n${r.out}`);
    assert.match(r.out, /不支持删除/);
    assert.equal(readFileSync(join(dir, 'calc.ts'), 'utf8'), original, '拒绝时文件不能被动过');
  });

  it('沙箱清理失败会在 stderr 上说一句（不静默）', () => {
    const dir = gitRepo();
    // 让验证命令把沙箱根目录设成只读 —— `git worktree remove` 删不掉里面的文件。
    // 这个形态最阴的地方：验证本身退出码 0、退出码也是 0，只有磁盘在漏。
    writeFileSync(join(dir, 'lockdir.js'), "require('node:fs').chmodSync('.', 0o500);\n", 'utf8');
    execFileSync('git', ['-C', dir, 'add', '-A'], { encoding: 'utf8' });
    execFileSync('git', ['-C', dir, 'commit', '-qm', 'lock'], { encoding: 'utf8' });

    const r = run(['patch', 'change.diff', '--verify', 'node lockdir.js'], dir);
    const sandboxes = join(dir, '.workspace', 'sandbox');
    try {
      assert.equal(r.code, 0, r.out);
      assert.match(r.err, /沙箱没清掉/, `清理失败必须出声（走 stderr，不毁 --json）：\n${r.out}`);
    } finally {
      if (existsSync(sandboxes)) {
        for (const name of readdirSync(sandboxes)) chmodSync(join(sandboxes, name), 0o700);
      }
      rmSync(sandboxes, { recursive: true, force: true });
      execFileSync('git', ['-C', dir, 'worktree', 'prune'], { encoding: 'utf8' });
    }
  });
});

describe('凭据缺失只拦「真会调模型」的命令', () => {
  /** 清掉继承来的 ANTHROPIC_* —— 否则本机真配过 key 时这两条会假阴性 */
  const BARE = { ANTHROPIC_API_KEY: undefined, ANTHROPIC_BASE_URL: undefined };

  /**
   * 闸从 `cli.ts` 挪进命令内部之后，这里负责**防漏**。
   *
   * 挪动的原因是顺序：闸排在命令自己的用法校验之前时，`rsi --rounds 0` 会先报
   * 「缺少模型凭据」。代价是每个调模型的入口都得记着自己调一次 —— 漏掉的那个会
   * 静默退回「403 一行空白红字」。所以逐条钉住。
   */
  it('每个会调模型的命令都自己把关（漏掉一个就退回 403 静默）', () => {
    for (const argv of [['run', '说一句话'], ['eval'], ['serve'], ['rsi'], ['rsi', 'regress']]) {
      const dir = tmp();
      run(['init'], dir);
      const r = run(argv, dir, BARE);
      assert.equal(r.code, 2, `${argv.join(' ')} 缺 key 应退出 2：${r.out}`);
      assert.match(r.out, /缺少模型凭据/, `${argv.join(' ')} 应说清缺什么：${r.out}`);
    }
  });

  it('不调模型的命令一个都不拦（lock 不该因为没 key 就跑不了）', () => {
    for (const argv of [['lock'], ['lock', '--check'], ['history'], ['trace', 'x']]) {
      const dir = tmp();
      run(['init'], dir);
      const r = run(argv, dir, BARE);
      assert.doesNotMatch(r.out, /缺少模型凭据/, `${argv.join(' ')} 不该要求凭据：${r.out}`);
    }
  });

  function projectWithEndpoint(): string {
    const dir = tmp();
    run(['init'], dir);
    writeFileSync(
      join(dir, 'harness.config.json'),
      JSON.stringify({
        appName: 'cred',
        model: 'claude-opus-5',
        endpoint: { apiKeyEnv: 'DEEPSEEK_API_KEY' },
      }),
      'utf8',
    );
    return dir;
  }

  it('声明了 apiKeyEnv 却没有 key ⇒ 退出码 2，文案里点名那个变量', () => {
    const dir = projectWithEndpoint();
    const r = run(['run', '随便跑跑'], dir, { ...BARE, DEEPSEEK_API_KEY: undefined });

    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /缺少模型凭据：DEEPSEEK_API_KEY/);
    assert.match(r.out, /\.env/, '要告诉人 key 该放哪儿，而不是只说他缺什么');
  });

  it('同一个工程，不调模型的命令照常工作（lock / trace 不该被凭据拦住）', () => {
    const dir = projectWithEndpoint();
    const r = run(['lock'], dir, { ...BARE, DEEPSEEK_API_KEY: undefined });
    assert.equal(r.code, 0, r.out);
  });

  it('key 放 .env 就能过凭据这一关（真实环境变量优先，两者都没有才报错）', () => {
    const dir = projectWithEndpoint();
    writeFileSync(join(dir, '.env'), 'DEEPSEEK_API_KEY=sk-test\n', 'utf8');
    // 端点指向一个必然连不上的地址：要证明的是「凭据检查放行了」，
    // 而不是「真能调通」—— 后者由离线 e2e 负责
    writeFileSync(
      join(dir, 'harness.config.json'),
      JSON.stringify({
        appName: 'cred',
        model: 'claude-opus-5',
        endpoint: { baseURL: 'http://127.0.0.1:1', apiKeyEnv: 'DEEPSEEK_API_KEY' },
      }),
      'utf8',
    );
    const r = run(['run', '随便跑跑'], dir, { ...BARE, DEEPSEEK_API_KEY: undefined });

    assert.doesNotMatch(r.out, /缺少模型凭据/, r.out);
    assert.equal(r.code, 1, `凭据过了之后应在调用阶段失败（退出码 1），实际 ${String(r.code)}`);
  });
});

describe('CLI 参数严格化', () => {
  it('未知 flag 退出码 2，并点名拼错的那个（不再静默当成没传）', () => {
    const dir = tmp();
    const r = run(['eval', '--saveh', 'x.json'], dir);
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /不认识 --saveh/);
  });

  it('非数字 flag 退出码 2（--timeout abc 此前等于「不设超时」）', () => {
    const dir = tmp();
    const r = run(['eval', '--timeout', 'abc'], dir);
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /--timeout 需要数字/);
  });

  it('report 的 --max-cost-growth 真的接到门上', () => {
    const dir = tmp();
    const mk = (costUsd: number) => ({
      total: 1,
      passed: 1,
      passRate: 1,
      tokens: 100,
      costUsd,
      costKnown: true,
      cases: [
        {
          name: 'c1',
          task: '任务原文',
          passed: true,
          failures: [],
          tokens: 100,
          costUsd,
          iterations: 1,
          durationMs: 1,
          stopReason: 'end_turn',
          excerpt: '',
          skills: [],
          subagents: [],
        },
      ],
      assetFingerprint: 'a',
      agent: 'main@1',
      skillHits: [],
    });
    writeFileSync(join(dir, 'base.json'), JSON.stringify(mk(0.01)), 'utf8');
    writeFileSync(join(dir, 'cand.json'), JSON.stringify(mk(0.0105)), 'utf8');

    const loose = run(['report', 'base.json', 'cand.json'], dir);
    assert.equal(loose.code, 0, loose.out);
    const tight = run(['report', 'base.json', 'cand.json', '--max-cost-growth', '0.01'], dir);
    assert.equal(tight.code, 1, tight.out);
    assert.match(tight.out, /成本/);
  });
});

it('eval --keep-traces 是合法 flag（此前只在注释里存在）', () => {
  const dir = tmp();
  run(['init'], dir);
  // 给一对**确定无效**的凭据 + 端点：要验证的是「flag 被接受了，于是走到了调用阶段」，
  // 而不是「凭据闸放行了」。没有 key 时退出码也是 2，与「不认识这个 flag」撞在一起，
  // 这条断言就失去区分能力了。
  const r = run(['eval', '--keep-traces'], dir, {
    ANTHROPIC_API_KEY: 'fake',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
  });
  assert.doesNotMatch(r.out, /不认识 --keep-traces/, r.out);
  assert.equal(r.code, 1, `flag 被接受后应在调用阶段失败（退出码 1），实际 ${String(r.code)}`);
});

describe('rsi revert <id>', () => {
  it('CLI 把 id 传到回滚逻辑：错 id 拒绝，对 id 逐字恢复', () => {
    const dir = tmp();
    run(['init'], dir);
    const config = loadConfig(dir);
    const before = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });
    const agent = before.agents[0];
    assert.ok(agent !== undefined);
    const original = readFileSync(agent.path, 'utf8');

    // 造一条「已采纳」记录，并让资产确实处于采纳后的状态
    const modified = `${agent.body}\n补上的一句。`;
    writeFileSync(agent.path, original.replace(agent.body, modified), 'utf8');
    const afterAssets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });

    mkdirSync(join(dir, '.workspace', 'rsi'), { recursive: true });
    writeFileSync(
      join(dir, '.workspace', 'rsi', 'journal.jsonl'),
      `${JSON.stringify({
        at: Date.now(),
        proposalId: 'p-right',
        status: 'accepted',
        target: 'agent:main',
        before: agent.body,
        after: modified,
        reason: 't',
        assetsBefore: before.fingerprint,
        assetsAfter: afterAssets.fingerprint,
        kind: 'asset',
      })}\n`,
      'utf8',
    );

    const wrong = run(['rsi', 'revert', 'p-wrong'], dir);
    assert.equal(wrong.code, 1, wrong.out);
    assert.match(wrong.out, /最近一条可回滚的采纳是 p-right/);

    const right = run(['rsi', 'revert', 'p-right'], dir);
    assert.equal(right.code, 0, right.out);
    assert.match(right.out, /已回滚 p-right/);
    assert.equal(readFileSync(agent.path, 'utf8'), original);
  });
});

describe('harness evidence', () => {
  it('从报告导出分层证据；重复 id 拒绝；拼错的 flag 退出码 2', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'harness.config.json'), '{}\n');
    mkdirSync(join(dir, '.workspace'), { recursive: true });
    writeFileSync(
      join(dir, '.workspace', 'traces.jsonl'),
      `${JSON.stringify({
        traceId: 't-ev',
        rootSpanId: 's0',
        spans: [],
        status: 'ok',
        totalUsage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0 },
      })}\n`,
    );
    writeFileSync(
      join(dir, '.workspace', 'report.json'),
      JSON.stringify({
        total: 1,
        passed: 0,
        passRate: 0,
        tokens: 2,
        costUsd: 0.01,
        costKnown: true,
        assetFingerprint: 'fp',
        agent: 'main@1',
        skillHits: [],
        cases: [
          {
            name: 'a',
            task: '任务甲',
            split: 'train',
            passed: false,
            failures: ['正文缺少 "x"'],
            tokens: 2,
            costUsd: 0.01,
            iterations: 1,
            durationMs: 1,
            stopReason: 'end_turn',
            excerpt: '输出',
            traceId: 't-ev',
            skills: [],
            subagents: [],
          },
        ],
      }),
    );

    const first = run(
      ['evidence', '--from-report', '.workspace/report.json', '--id', 'ev-cli'],
      dir,
    );
    assert.equal(first.code, 0, first.out);
    const corpus = join(dir, '.workspace', 'evidence', 'ev-cli');
    assert.ok(existsSync(join(corpus, 'overview.md')));
    assert.ok(existsSync(join(corpus, 'index.json')));
    assert.match(readFileSync(join(corpus, 'overview.md'), 'utf8'), /\[a\]/);

    const again = run(
      ['evidence', '--from-report', '.workspace/report.json', '--id', 'ev-cli'],
      dir,
    );
    assert.equal(again.code, 1, again.out);
    assert.match(again.out, /不覆盖历史证据/);

    const typo = run(
      ['evidence', '--from-report', '.workspace/report.json', '--id', 'x', '--oops'],
      dir,
    );
    assert.equal(typo.code, 2, typo.out);
    assert.match(typo.out, /不认识 --oops/);
  });
});

describe('harness rsi --remote', () => {
  it('没有 remote 配置时报清楚缺什么（不是「不认识这个 flag」）', () => {
    const dir = tmp();
    run(['init'], dir);
    // 把 apiKeyEnv 指向一个没有值的变量：否则 `assertEndpointKey` 会在
    // `ANTHROPIC_API_KEY` 上直接放行，这条断言就永远绿（空跑过一轮才发现）
    const cfgPath = join(dir, 'harness.config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
    writeFileSync(
      cfgPath,
      JSON.stringify(
        { ...cfg, endpoint: { ...(cfg.endpoint as object), apiKeyEnv: 'PROBE_MODEL_KEY' } },
        null,
        2,
      ),
    );

    const r = run(['rsi', '--remote', 'http://127.0.0.1:18080'], dir, {
      PROBE_MODEL_KEY: undefined,
    });
    assert.equal(r.code, 2);
    assert.doesNotMatch(r.out, /不认识 --remote/);
    assert.match(r.out, /配置里没有 "remote" 段/);
    // 凭据闸必须排在它后面：否则用户先被叫去配 key，配完才被告知配置没写
    assert.doesNotMatch(r.out, /缺少模型凭据/);
  });

  it('allowStaging 没开就不许动远端（验证期间服务会对外提供候选）', () => {
    const dir = tmp();
    run(['init'], dir);
    const cfgPath = join(dir, 'harness.config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
    writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          ...cfg,
          remote: { url: 'http://127.0.0.1:1', prompts: { 'agent:main': 'agents/main.md' } },
        },
        null,
        2,
      ),
    );

    const r = run(['rsi', '--remote', 'http://127.0.0.1:1'], dir);
    assert.equal(r.code, 2);
    assert.match(r.out, /allowStaging/);
    assert.match(r.out, /对外提供/, '要说清暴露面，而不是只说「没权限」');
  });

  it('regress 是只读的，所以不被 allowStaging 挡住（那道门是给「写」签字的）', () => {
    const dir = tmp();
    run(['init'], dir);
    const cfgPath = join(dir, 'harness.config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
    writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          ...cfg,
          remote: { url: 'http://127.0.0.1:1', prompts: { 'agent:main': 'agents/main.md' } },
        },
        null,
        2,
      ),
    );
    // 没有采纳记录 ⇒ 会报「找不到基准」，但**不该**报 allowStaging：
    // 它到那一步之前就已经证明自己越过了写门
    const r = run(['rsi', 'regress', '--remote', 'http://127.0.0.1:1'], dir);
    assert.doesNotMatch(r.out, /allowStaging/);
  });

  it('子命令不能带 --remote（否则就是静默无视它）', () => {
    const dir = tmp();
    run(['init'], dir);
    const r = run(['rsi', 'status', '--remote', 'http://127.0.0.1:18080'], dir);
    assert.equal(r.code, 2);
    assert.match(r.out, /只用于跑轮次/);
  });
});

describe('--remote 与本地凭据闸', () => {
  it('远程评测不需要本地模型 key（本地一次都不调）', async () => {
    const dir = tmp();
    run(['init'], dir);
    // 指向一个一定连不上的地址：要验的是「没有 key 也不该在凭据闸上停下」，
    // 而不是「它能连上」—— 报错文案里出现「缺少模型凭据」就是顺序错了
    const r = run(
      ['eval', '--remote', 'http://127.0.0.1:1', '--token-env', 'HARNESS_PROBE_TOKEN'],
      dir,
      {
        // 显式抹掉继承来的 key：不抹的话这条测试在有 key 的机器上永远绿，等于没测
        DEEPSEEK_API_KEY: undefined,
        ANTHROPIC_API_KEY: undefined,
        HARNESS_PROBE_TOKEN: 'dummy',
      },
    );
    assert.doesNotMatch(r.out, /缺少模型凭据/);
  });

  it('--watch 允许 --remote（常驻推进也要能推远端），但同样要求配置', () => {
    const dir = tmp();
    run(['init'], dir);
    const r = run(['rsi', '--watch', '--remote', 'http://127.0.0.1:18080'], dir);
    assert.equal(r.code, 2);
    // 不是「不支持」，而是「配置没写」—— 两者对用户的下一步完全不同
    assert.match(r.out, /配置里没有 "remote" 段/);
    assert.doesNotMatch(r.out, /不认识 --remote/);
  });
});

describe('--help', () => {
  /** `harness rsi --help` 曾经报「rsi 没有子命令 "--help"」—— 在求助时给一条用法错误 */
  it('任何命令后面都能问用法，且退出码 0', () => {
    for (const argv of [
      ['--help'],
      ['help'],
      ['rsi', '--help'],
      ['eval', '-h'],
      ['patch', '--help'],
    ]) {
      const r = run(argv, tmp());
      assert.equal(r.code, 0, `${argv.join(' ')} 应退出 0：${r.out}`);
      assert.match(r.out, /用法：harness/, `${argv.join(' ')} 应打印用法`);
    }
  });

  it('`--help` 后面跟一个词也不会被当成它的值', () => {
    // parseArgs 会把 `--help revert` 读成 flags.help = 'revert'，所以判定必须扫原始 argv
    const r = run(['rsi', '--help', 'revert'], tmp());
    assert.equal(r.code, 0);
    assert.match(r.out, /用法：harness/);
  });
});

describe('远程预检的拒绝文案（纯函数，单独断言）', () => {
  // 这段字是使用者唯一能看到的诊断：说错「哪两段不一致」会让人去 sync 一个本来已经
  // 一致的文件，漏掉「sync-remote 补不上」会让人把 --sync-remote 反复试到放弃。
  const row = (over: Partial<PreflightRow> = {}): PreflightRow => ({
    target: 'agent:report',
    agent: 'report',
    file: '/svc/prompts/report.md',
    local: 'aaaaaaaaaaaa',
    remote: 'bbbbbbbbbbbb',
    asset: 'aaaaaaaaaaaa',
    ok: false,
    ...over,
  });

  it('服务与映射文件不一致 ⇒ 点名两段 + 给出 sync-remote 这条路', () => {
    const { message, unfixable } = preflightRefusal([row()]);
    assert.equal(unfixable, false);
    assert.match(message, /本地资产与将要评测的远端文件不是同一份，先 sync-remote 或修映射/);
    assert.match(message, /映射文件 aaaaaaaaaaaa \/ 服务 bbbbbbbbbbbb/);
    assert.match(message, /--sync-remote/);
    assert.doesNotMatch(message, /harness 资产/, '资产这一段是一致的，不该混进来');
  });

  it('harness 资产与映射文件不一致 ⇒ 单列这一段', () => {
    // 服务 = 映射文件，只有 harness 资产不同（「改了但没 --sync-remote」的典型形态）
    const { message, unfixable } = preflightRefusal([
      row({ remote: 'aaaaaaaaaaaa', asset: 'cccccccccccc' }),
    ]);
    assert.equal(unfixable, false);
    assert.match(message, /harness 资产 cccccccccccc \/ 映射文件 aaaaaaaaaaaa/);
    assert.doesNotMatch(message, /映射文件 aaaaaaaaaaaa \/ 服务/);
  });

  it('harness 里缺资产 ⇒ unfixable：sync-remote 补不上，先修映射', () => {
    const { message, unfixable } = preflightRefusal([row({ asset: undefined })]);
    assert.equal(unfixable, true);
    assert.match(message, /agents\/ 里没有这个 agent/);
    assert.match(message, /sync-remote 补不上这一类/);
  });

  it('--sync-remote 推完复核仍不一致 ⇒ 报「服务可能没重载」，不再重复 sync-remote', () => {
    const { message } = preflightRefusal([row()], { afterPush: true });
    assert.match(message, /仍不一致/);
    assert.match(message, /\/admin\/reload/);
    assert.doesNotMatch(message, /加 --sync-remote/);
  });
});

describe('远程两条入口（--agent 缺席时必须自己说出来）', () => {
  /**
   * 这条测的是**实测代价**：同一份资产、同一个服务，`eval --remote` 不带 `--agent`（走
   * 意图层 `<base>/a2a`）得到 14/16，而 `rsi --remote` 强制 `remote.agent`（直连
   * `<base>/agents/<id>/a2a`）得到 16/16 —— 报告里除了 `routedTo` 没有别的线索，
   * 于是「这台 agent 到底有没有问题」会被两条入口的差异盖掉。
   */
  it('点名两条入口，并给出该加的 flag', () => {
    const note = entryPointNote({ agentFlag: undefined, configAgent: 'billing' });
    assert.match(note ?? '', /意图层/);
    assert.match(note ?? '', /--agent billing/);
    assert.match(note ?? '', /不可比/);
  });

  it('给了 --agent ⇒ 两条路径是同一个入口，不必说话', () => {
    assert.equal(entryPointNote({ agentFlag: 'billing', configAgent: 'billing' }), undefined);
  });

  it('配置里没有 remote.agent（只写了映射）⇒ 不猜', () => {
    assert.equal(entryPointNote({ agentFlag: undefined, configAgent: undefined }), undefined);
  });

  it('CLI 上真的会打出来（不是只存在于单测的函数）', () => {
    const dir = tmp();
    run(['init'], dir);
    const path = join(dir, 'harness.config.json');
    const cfg = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    cfg.remote = {
      url: 'http://127.0.0.1:1',
      tokenEnv: 'HARNESS_PROBE_TOKEN',
      agent: 'main',
      prompts: { 'agent:main': 'agents/main.md' },
    };
    writeFileSync(path, JSON.stringify(cfg, null, 2), 'utf8');

    const r = run(['eval', '--remote', 'http://127.0.0.1:1'], dir, {
      HARNESS_PROBE_TOKEN: 'probe',
    });
    // 端口是死的，退出码必然非 0；要说的是那条提示，不是评测结果
    assert.match(r.err, /意图层/, r.err);
    assert.match(r.err, /--agent main/, r.err);
  });

  it('带 --agent 时那条提示不出现（否则每次远程评测都多一行噪音）', () => {
    const dir = tmp();
    run(['init'], dir);
    const path = join(dir, 'harness.config.json');
    const cfg = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    cfg.remote = {
      url: 'http://127.0.0.1:1',
      tokenEnv: 'HARNESS_PROBE_TOKEN',
      agent: 'main',
      prompts: { 'agent:main': 'agents/main.md' },
    };
    writeFileSync(path, JSON.stringify(cfg, null, 2), 'utf8');

    const r = run(['eval', '--remote', 'http://127.0.0.1:1', '--agent', 'main'], dir, {
      HARNESS_PROBE_TOKEN: 'probe',
    });
    assert.doesNotMatch(r.err, /意图层/, r.err);
  });
});
