/**
 * 远程舞台：写盘 / 重载 / 还原 / 崩溃回收。
 *
 * 这些断言对应的是**唯一一次可以让远程停在错误状态**的机会。所以每条都写清「不这样会怎样」：
 * 少一次重载 = 服务还跑着候选；少一次还原 = 未验证的提示词留在盘上；pending 没清 =
 * 下次启动把已完成的轮次当成崩溃来回收。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { AssetSet } from '../../src/assets/types.js';
import { loadConfig, type RemoteConfig } from '../../src/config/index.js';
import { readPending } from '../../src/rsi/record/pending.js';
import type { Proposal } from '../../src/rsi/types.js';
import { bodyDigest, RemoteStager } from '../../src/rsi/verify/remote.js';
import { fingerprint } from '../../src/util/hash.js';

function project(opts: { harness?: boolean } = {}): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'remote-stage-'));
  mkdirSync(join(dir, 'agents'), { recursive: true });
  mkdirSync(join(dir, 'workspace'), { recursive: true });
  // harness 侧的那一份：预检的第三段对账要读它。少了它会被判成「映射指向仓库外的
  // 提示词」—— 「RSI 改的那份」与「服务读的那份」都说不清
  if (opts.harness ?? true) {
    writeFileSync(
      join(dir, 'agents', 'main.md'),
      '---\nname: main\ndescription: harness 侧那份\n---\n旧正文。\n',
    );
  }
  const file = join(dir, 'svc-prompts', 'main.md');
  mkdirSync(join(dir, 'svc-prompts'), { recursive: true });
  writeFileSync(file, '---\nname: main\ndescription: 远端那份\n---\n旧正文。\n');
  return { dir, file };
}

function remoteOf(file: string): RemoteConfig {
  return {
    url: 'http://svc',
    tokenEnv: 'HARNESS_REMOTE_TOKEN',
    prompts: { 'agent:main': file },
    allowStaging: true,
    reloadPath: '/admin/reload',
    promptsPath: '/admin/prompts',
  };
}

/** 假服务：digest 取文件当前内容，重载次数可断言 */
function fakeRemote(file: string): {
  impl: (url: string, init?: RequestInit) => Promise<Response>;
  reloads: number;
  puts: number;
  failReloadAfter?: number;
} {
  const state = {
    reloads: 0,
    puts: 0,
    failReloadAfter: undefined as number | undefined,
    impl: async (_url: string, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? 'GET';
      if (method === 'GET') {
        const digest = bodyDigest(readFileSync(file, 'utf8').split(/^---$/m).slice(2).join('---'));
        return new Response(JSON.stringify({ agents: [{ agent: 'main', prompt: { digest } }] }), {
          status: 200,
        });
      }
      // PUT 就是「把正文写进服务读的那份文件」—— 假服务如实落盘，digest 随之改变
      if (method === 'PUT') {
        state.puts += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as { text?: string };
        writeFileSync(file, body.text ?? '');
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      state.reloads += 1;
      if (state.failReloadAfter !== undefined && state.reloads > state.failReloadAfter) {
        return new Response(JSON.stringify({ error: '文件坏了' }), { status: 400 });
      }
      return new Response(JSON.stringify({ ok: true, changed: [], unchanged: [] }), {
        status: 200,
      });
    },
  };
  return {
    get impl() {
      return state.impl;
    },
    get reloads() {
      return state.reloads;
    },
    get puts() {
      return state.puts;
    },
    get failReloadAfter() {
      return state.failReloadAfter;
    },
    set failReloadAfter(v: number | undefined) {
      state.failReloadAfter = v;
    },
  } as never;
}

function assetsWith(body: string): AssetSet {
  const asset = {
    kind: 'agent' as const,
    name: 'main',
    version: '1',
    description: 'x',
    body,
    fingerprint: 'f',
    path: '/tmp/whatever/agents/main.md',
    model: undefined,
    tools: [],
    toolsDeclared: false,
    businessTools: [],
    businessToolsDeclared: false,
    maxIterations: undefined,
    maxCostUsd: undefined,
    subagents: [],
  };
  return { skills: [], agents: [asset], fingerprint: 'set' } as unknown as AssetSet;
}

function proposalOf(before: string, after: string): Proposal {
  return {
    id: 'p-test',
    modeId: 'm',
    kind: 'wrong_answer',
    rationale: 'r',
    patch: { target: 'agent:main', before, after },
    layer: 'L1',
  };
}

describe('远程舞台', () => {
  it('stage 写正文但保留目标文件的 frontmatter；restore 写回并各重载一次', async () => {
    const { dir, file } = project();
    const fake = fakeRemote(file);
    const stager = new RemoteStager({
      config: loadConfig(dir),
      remote: remoteOf(file),
      fetchImpl: fake.impl,
      env: { HARNESS_REMOTE_TOKEN: 'k' },
    });

    const { restore, before, after } = await stager.stage(
      proposalOf('旧正文。', '新正文。'),
      assetsWith('新正文。'),
    );
    assert.notEqual(before, after);

    const onDisk = readFileSync(file, 'utf8');
    assert.match(onDisk, /新正文/, '候选必须真的写到远端那份文件上');
    assert.match(onDisk, /description: 远端那份/, 'frontmatter 不能被抹掉（那会顺手删元数据）');
    assert.equal(fake.reloads, 1, '写完必须重载，否则服务还跑旧提示词');
    assert.ok(readPending(loadConfig(dir)) !== undefined, 'stage 期间必须有 pending 记录');

    await restore();
    assert.match(readFileSync(file, 'utf8'), /旧正文/, 'restore 必须把内容写回去');
    assert.equal(fake.reloads, 2, '写回之后也要重载 —— 只写文件不重载等于没还原');
    assert.equal(readPending(loadConfig(dir)), undefined, '还原完成后记录要清掉');
  });

  it('写盘后重载失败、但还原时重载成功 ⇒ 文件还原 + pending 清掉，原错误照旧抛出', async () => {
    const { dir, file } = project();
    const fake = fakeRemote(file);
    fake.failReloadAfter = 0; // 只有第一次（候选那次）失败
    let calls = 0;
    const flaky = async (url: string, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? 'GET';
      if (method !== 'POST') return fake.impl(url, init);
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: '文件坏了' }), { status: 400 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    const stager = new RemoteStager({
      config: loadConfig(dir),
      remote: remoteOf(file),
      fetchImpl: flaky,
      env: { HARNESS_REMOTE_TOKEN: 'k' },
    });

    await assert.rejects(
      () => stager.stage(proposalOf('旧正文。', '新正文。'), assetsWith('新正文。')),
      /返回 400/,
    );
    assert.match(readFileSync(file, 'utf8'), /旧正文/, '重载失败时文件也必须还原');
    assert.equal(readPending(loadConfig(dir)), undefined, '还原+重载都成了，记录就该清');
  });

  it('重载一直失败 ⇒ 文件还原但**记录保留**（远端状态未确认，下次补重载）', async () => {
    const { dir, file } = project();
    const stager = new RemoteStager({
      config: loadConfig(dir),
      remote: remoteOf(file),
      // 写正文成功、重载永远失败：这才是「远端可能跑着候选、但没人确认」的状态。
      // 若连写都失败（PUT 4xx），远端从未改变，pending 就该清掉 —— 见下面那条 404 用例
      fetchImpl: async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        if (method === 'PUT') return new Response(JSON.stringify({ ok: true }), { status: 200 });
        if (method === 'GET') return fakeRemote(file).impl(url, init);
        return new Response(JSON.stringify({ error: '起不来了' }), { status: 400 });
      },
      env: { HARNESS_REMOTE_TOKEN: 'k' },
    });

    await assert.rejects(
      () => stager.stage(proposalOf('旧正文。', '新正文。'), assetsWith('新正文。')),
      /返回 400/,
    );
    assert.match(readFileSync(file, 'utf8'), /旧正文/, '文件已还原');
    assert.ok(
      readPending(loadConfig(dir)) !== undefined,
      '重载从未成功 ⇒ 远端可能还跑着候选，记录必须留着让下次启动补一次',
    );
  });

  it('还原时重载失败 ⇒ 记录**保留**（下次启动会再试），且报错说清远端状态', async () => {
    const { dir, file } = project();
    const fake = fakeRemote(file);
    const stager = new RemoteStager({
      config: loadConfig(dir),
      remote: remoteOf(file),
      fetchImpl: fake.impl,
      env: { HARNESS_REMOTE_TOKEN: 'k' },
    });
    const { restore } = await stager.stage(
      proposalOf('旧正文。', '新正文。'),
      assetsWith('新正文。'),
    );
    fake.failReloadAfter = 1; // 第二次（还原时）失败
    await assert.rejects(() => restore(), /返回 400/);
    assert.match(readFileSync(file, 'utf8'), /旧正文/, '文件已还原');
    assert.ok(
      readPending(loadConfig(dir)) !== undefined,
      '重载没成功，记录不能清 —— 否则下次不知道要补重载',
    );
  });

  it('recoverPending 把崩溃留下的候选还原，并在无残留时安静返回 undefined', async () => {
    const { dir, file } = project();
    const fake = fakeRemote(file);
    const stager = new RemoteStager({
      config: loadConfig(dir),
      remote: remoteOf(file),
      fetchImpl: fake.impl,
      env: { HARNESS_REMOTE_TOKEN: 'k' },
    });
    assert.equal(await stager.recoverPending(), undefined, '没有待回收时不该报错也不该乱动');

    // 模拟「写完就崩」：stage 之后不 restore，进程没了
    await stager.stage(proposalOf('旧正文。', '崩溃前的候选。'), assetsWith('崩溃前的候选。'));
    assert.match(readFileSync(file, 'utf8'), /崩溃前的候选/);

    const again = new RemoteStager({
      config: loadConfig(dir),
      remote: remoteOf(file),
      fetchImpl: fake.impl,
      env: { HARNESS_REMOTE_TOKEN: 'k' },
    });
    const msg = await again.recoverPending();
    assert.match(String(msg), /回收了一个未完成验证的远程改动/);
    assert.match(readFileSync(file, 'utf8'), /旧正文/, '下次启动必须把未验证的候选还原');
    assert.equal(readPending(loadConfig(dir)), undefined);
  });

  it('预检：本地与远端不一致就报出来，一致才算过', async () => {
    const { dir, file } = project();
    const fake = fakeRemote(file);
    const stager = new RemoteStager({
      config: loadConfig(dir),
      remote: remoteOf(file),
      fetchImpl: fake.impl,
      env: { HARNESS_REMOTE_TOKEN: 'k' },
    });
    assert.equal(
      (await stager.preflight()).ok,
      true,
      '假服务的 digest 取自同一份文件，harness 兜底读到的 agents/main.md 也一致，应当过',
    );

    // 远端说的 digest 与本地文件对不上 ⇒ 基线不是当前资产跑出来的
    const drift = new RemoteStager({
      config: loadConfig(dir),
      remote: remoteOf(file),
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ agents: [{ agent: 'main', prompt: { digest: 'deadbeef0000' } }] }),
          {
            status: 200,
          },
        ),
      env: { HARNESS_REMOTE_TOKEN: 'k' },
    });
    const pre = await drift.preflight();
    assert.equal(pre.ok, false);
    assert.equal(pre.rows[0]?.remote, 'deadbeef0000');
    assert.equal(pre.rows[0]?.target, 'agent:main');
  });

  it('服务端没有写提示词的接口（PUT 404）⇒ 拒绝，而不是写本地那份就当成功', async () => {
    const { dir, file } = project();
    const stager = new RemoteStager({
      config: loadConfig(dir),
      remote: remoteOf(file),
      fetchImpl: async (url: string, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'PUT') {
          return new Response(JSON.stringify({ error: '路径不存在' }), { status: 404 });
        }
        return fakeRemote(file).impl(url, init);
      },
      env: { HARNESS_REMOTE_TOKEN: 'k' },
    });

    // 只有「写本地文件 + 重载」的年代，这一步会静默通过：远端重读它自己那份没被改过的
    // 文件，于是验证测的是旧提示词，涨点是噪声，而账本上写着「已采纳」
    await assert.rejects(
      () => stager.stage(proposalOf('旧正文。', '新正文。'), assetsWith('新正文。')),
      /0\.2\.3/,
    );
    assert.equal(
      readPending(loadConfig(dir)),
      undefined,
      '写都没写进去，不该留 pending —— 它表示「远端可能停在候选上」，这里不成立',
    );
  });

  it('写完重载都成功、但服务报的 digest 还是旧的 ⇒ 判「候选没生效」并还原', async () => {
    const { dir, file } = project();
    const before = bodyDigest('旧正文。');
    const stager = new RemoteStager({
      config: loadConfig(dir),
      remote: remoteOf(file),
      fetchImpl: async (_url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET') {
          // 跨机部署的真相：服务读的是它自己那份，永远报同一个 digest
          return new Response(
            JSON.stringify({ agents: [{ agent: 'main', prompt: { digest: before } }] }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      env: { HARNESS_REMOTE_TOKEN: 'k' },
    });

    await assert.rejects(
      () => stager.stage(proposalOf('旧正文。', '新正文。'), assetsWith('新正文。')),
      /没有真的生效/,
    );
    assert.match(readFileSync(file, 'utf8'), /旧正文/, '失败必须还原，不能让本地停在候选上');
    assert.equal(readPending(loadConfig(dir)), undefined, '还原成功就该清记录');
  });
});

describe('预检的三方对账 —— harness 资产 vs 映射文件 vs 服务', () => {
  // 只比「映射文件 = 服务」会漏掉最要命的一种配置错：映射指向仓库外的另一份提示词。
  // 那时服务与映射文件一致，但被评测的正文根本不是 agents/<id>.md 里那份 ——
  // RSI 改 A、评 B，通过率变化与提案无关，而报告里一点异常都看不出来。

  it('harness 资产与映射文件不是同一份 ⇒ ok=false，且 asset / local 分开报', async () => {
    const { dir, file } = project();
    const stager = new RemoteStager({
      config: loadConfig(dir),
      remote: remoteOf(file),
      fetchImpl: fakeRemote(file).impl,
      env: { HARNESS_REMOTE_TOKEN: 'k' },
    });

    const pre = await stager.preflight(assetsWith('改过但没推的正文。'));
    assert.equal(pre.ok, false, '服务 = 映射文件，但映射文件 ≠ harness 资产 —— 这就是漂移');
    assert.equal(pre.rows[0]?.asset, bodyDigest('改过但没推的正文。'));
    assert.equal(pre.rows[0]?.local, bodyDigest('旧正文。'), '映射文件仍是被评测的那份');
    assert.notEqual(pre.rows[0]?.asset, pre.rows[0]?.local);
  });

  it('harness 里没有这个 agent ⇒ asset=undefined 且 ok=false（sync-remote 补不上）', async () => {
    const { dir, file } = project({ harness: false });
    const stager = new RemoteStager({
      config: loadConfig(dir),
      remote: remoteOf(file),
      fetchImpl: fakeRemote(file).impl,
      env: { HARNESS_REMOTE_TOKEN: 'k' },
    });
    const empty = { skills: [], agents: [], fingerprint: 'set' } as unknown as AssetSet;
    const pre = await stager.preflight(empty);
    assert.equal(pre.ok, false, '映射指向一个 harness 里不存在的 agent，不该静默放过');
    assert.equal(pre.rows[0]?.asset, undefined);
  });

  it('对账用**正文**口径（固定向量）：frontmatter 不同但正文相同 ⇒ 同一份', async () => {
    // 跨仓锚点：与服务侧 `prompt-file.ts` 的 digest 同算法（sha256(trim(正文)) 前 12 位）。
    // 若这里改用 util/hash.ts 的整文件指纹，下面这条会红 —— 症状是预检永远报漂移，
    // 于是这个功能看起来永远没配好。
    const remoteText = '---\nname: main\ndescription: 远端那份\n---\n\n你是报告助手。\n';
    const harnessText = '---\nname: main\ndescription: harness 侧\nversion: 2\n---\n你是报告助手。';
    const dir = mkdtempSync(join(tmpdir(), 'remote-stage-'));
    mkdirSync(join(dir, 'agents'), { recursive: true });
    mkdirSync(join(dir, 'workspace'), { recursive: true });
    mkdirSync(join(dir, 'svc-prompts'), { recursive: true });
    const file = join(dir, 'svc-prompts', 'main.md');
    writeFileSync(file, remoteText);
    writeFileSync(join(dir, 'agents', 'main.md'), harnessText);

    const stager = new RemoteStager({
      config: loadConfig(dir),
      remote: remoteOf(file),
      fetchImpl: fakeRemote(file).impl,
      env: { HARNESS_REMOTE_TOKEN: 'k' },
    });
    const pre = await stager.preflight();
    assert.equal(pre.ok, true, '正文相同 ⇒ 同一份；frontmatter 差异不算漂移');
    assert.equal(pre.rows[0]?.asset, 'd9d5400c2b9f');
    assert.equal(pre.rows[0]?.local, 'd9d5400c2b9f');
    // 对照：整文件指纹两边都不同 —— 证明这条断言真的能区分两种口径
    assert.notEqual(fingerprint(remoteText), 'd9d5400c2b9f');
    assert.notEqual(fingerprint(harnessText), 'd9d5400c2b9f');
  });
});

describe('bodyDigest 固定向量 —— 与 service 侧 prompt-file.ts 的跨仓锚点', () => {
  // 这些值是**钉死的**：算法是 sha256(trim(正文)) 取 hex 前 12 位。任何一侧改了算法
  // （比如把 frontmatter 也算进去、或换成全文不 trim），本测试在那一侧就会红 ——
  // 而不是等远程预检一直报「不一致」才被发现。另一侧的同名单元测试：
  // agentia-service tests/prompt-file.test.ts。
  it('已知输入 ⇒ 已知 digest', () => {
    assert.equal(bodyDigest('你好'), '670d9743542c');
    assert.equal(bodyDigest('hello world'), 'b94d27b9934d');
    assert.equal(bodyDigest('agentia 跨仓对账'), '1ac6d1f79cf8');
  });

  it('首尾空白被 trim 掉 —— 这是算法的一部分，也钉死', () => {
    assert.equal(bodyDigest('\n  你好 \n'), '670d9743542c');
  });
});

describe('远程调用的地址', () => {
  /**
   * 这一条盯的是「请求发到哪」，不是「响应怎么解析」。
   *
   * 旧的测试桩只读 `init`、不看 URL，于是 `path` 从来没被拼进地址而没人发现：请求打到
   * 服务根路径，`/admin/prompts` 回 404「路径不存在: GET /」。症状是「远程 RSI 一开跑
   * 就报配置错」，而 `eval --remote` 走另一条 A2A 链路，一切正常 —— 两份证据互相矛盾。
   */
  it('预检打在 base + /admin/prompts 上，尾斜杠不会拼出双斜杠', async () => {
    const { dir, file } = project();
    const seen: string[] = [];
    const stub = async (url: string): Promise<Response> => {
      seen.push(url);
      if (url.endsWith('/admin/prompts')) {
        const digest = bodyDigest(readFileSync(file, 'utf8').split(/^---$/m).slice(2).join('---'));
        return new Response(JSON.stringify({ agents: [{ agent: 'main', prompt: { digest } }] }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    const stager = new RemoteStager({
      config: loadConfig(dir),
      // 带尾斜杠：`http://svc` 与 `http://svc/` 是同一个服务，不能拼成 `http://svc//admin/...`
      remote: { ...remoteOf(file), url: 'http://svc/' },
      fetchImpl: stub,
      env: { HARNESS_REMOTE_TOKEN: 'k' },
    });

    const pre = await stager.preflight(assetsWith('旧正文。'));
    assert.equal(pre.ok, true);
    assert.deepEqual(seen, ['http://svc/admin/prompts']);
  });
});
