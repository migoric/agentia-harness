/**
 * 远端装配（`rsi/verify/remote-session.ts`）：CLI 与 Web 闭环 / job 共用的那一份。
 *
 * 这里测的是「装配」而不是 `RemoteStager` 内部（那个由 remote-stage.test.ts 管）：
 * 预检、allowStaging 门、sync 覆盖、覆盖项（url / variant / world / sync）如何组合，
 * 以及 runner / stage / push 三件产物是否指向同一份远端配置。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { discoverAssets } from '../../src/assets/discover.js';
import type { AssetSet } from '../../src/assets/types.js';
import { loadConfig } from '../../src/config/index.js';
import { HarnessError } from '../../src/errors.js';
import type { Proposal } from '../../src/rsi/types.js';
import { bodyDigest } from '../../src/rsi/verify/prompt-wire.js';
import {
  normalizeRemoteSpec,
  openRemoteStage,
  pushRemoteAssets,
} from '../../src/rsi/verify/remote-session.js';

const BODY = '已发布的正文。';
const CANDIDATE = '候选正文。';
const ENV = { HARNESS_REMOTE_TOKEN: 'tok' };

interface Project {
  readonly dir: string;
  /** harness 侧的映射文件（`remote.prompts['agent:main']` 指向它） */
  readonly author: string;
  /** 服务自己读的两份（跨机部署下与 author 不是同一个文件） */
  readonly published: string;
  readonly shadow: string;
}

function project(opts: { variant?: boolean; allowStaging?: boolean } = {}): Project {
  const dir = mkdtempSync(join(tmpdir(), 'remote-session-'));
  const write = (rel: string, text: string): void => {
    const p = join(dir, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text, 'utf8');
  };
  const prompt = (body: string): string =>
    `---\nname: main\nversion: 1\ndescription: 主 agent\n---\n${body}\n`;
  write('agents/main.md', prompt(BODY));
  write('author/main.md', prompt(BODY));
  write('svc/main.md', prompt(BODY));
  write('svc/variants/shadow/main.md', prompt(BODY));
  write(
    'harness.config.json',
    JSON.stringify({
      model: 'claude-opus-5',
      remote: {
        url: 'http://svc',
        agent: 'main',
        prompts: { 'agent:main': 'author/main.md' },
        allowStaging: opts.allowStaging ?? true,
        ...(opts.variant === true ? { variant: 'shadow' } : {}),
      },
    }),
  );
  return {
    dir,
    author: join(dir, 'author', 'main.md'),
    published: join(dir, 'svc', 'main.md'),
    shadow: join(dir, 'svc', 'variants', 'shadow', 'main.md'),
  };
}

function assetsOf(dir: string): AssetSet {
  const config = loadConfig(dir);
  return discoverAssets({
    skills: config.skillsDir,
    agents: config.agentsDir,
    tools: config.toolsDir,
  });
}

/** 假服务：按 `?variant=shadow` 选文件；PUT 落盘；POST 记一次重载 */
function fakeService(p: Project): {
  impl: (url: string, init?: RequestInit) => Promise<Response>;
  puts: string[];
  reloads: number;
} {
  const state = { puts: [] as string[], reloads: 0 };
  const targetOf = (url: string): string =>
    url.includes('variant=shadow') ? p.shadow : p.published;
  const digestOf = (file: string): string => {
    const text = readFileSync(file, 'utf8');
    return bodyDigest(text.split(/^---$/m).slice(2).join('---'));
  };
  return {
    get puts() {
      return state.puts;
    },
    get reloads() {
      return state.reloads;
    },
    impl: async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET') {
        return new Response(
          JSON.stringify({
            agents: [{ agent: 'main', prompt: { digest: digestOf(targetOf(url)) } }],
          }),
          { status: 200 },
        );
      }
      if (method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { text?: string };
        const target = targetOf(url);
        state.puts.push(target);
        writeFileSync(target, body.text ?? '');
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      state.reloads += 1;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  };
}

function assetsWith(body: string): AssetSet {
  return {
    skills: [],
    agents: [
      {
        kind: 'agent',
        name: 'main',
        version: '1',
        description: 'x',
        body,
        fingerprint: 'f',
        path: '/tmp/whatever/agents/main.md',
      },
    ],
    fingerprint: 'set',
  } as unknown as AssetSet;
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

describe('remote-session / 参数归一化', () => {
  it('true / 字符串 / 对象都被归一；false 与 undefined = 不连远端', () => {
    assert.equal(normalizeRemoteSpec(undefined), undefined);
    assert.equal(normalizeRemoteSpec(false), undefined);
    assert.deepEqual(normalizeRemoteSpec(true), {});
    assert.deepEqual(normalizeRemoteSpec('http://svc/'), { url: 'http://svc' });
    assert.deepEqual(normalizeRemoteSpec({ url: 'https://svc/', variant: 'canary', world: true }), {
      url: 'https://svc',
      variant: 'canary',
      world: true,
    });
    assert.deepEqual(normalizeRemoteSpec({}), {});
  });

  it('非法形状 / 未知键 / 非 http 地址 / 非法变体名 ⇒ control.invalid', () => {
    const bad: unknown[] = [
      42,
      'ftp://svc',
      'not a url',
      [],
      { bogus: 1 },
      { url: 'svc' },
      { world: 'yes' },
      { sync: 1 },
      { variant: '../escape' },
      { variant: '' },
    ];
    for (const raw of bad) {
      assert.throws(
        () => normalizeRemoteSpec(raw),
        (e: unknown) => e instanceof HarnessError && e.code === 'control.invalid',
        JSON.stringify(raw),
      );
    }
  });
});

describe('remote-session / 装配', () => {
  it('runner / stage / push 指向同一份配置；stage 只写变体槽并还原', async () => {
    const p = project({ variant: true });
    const fake = fakeService(p);
    const assets = assetsOf(p.dir);
    const stage = await openRemoteStage({
      config: loadConfig(p.dir),
      assets,
      spec: {},
      fetchImpl: fake.impl,
      env: ENV,
    });
    assert.equal(stage.runner.agent.name, 'remote:main');
    assert.equal(stage.canStage('agent:main'), true);
    assert.equal(stage.canStage('skill:x'), false);
    assert.match(stage.onlineNote() ?? '', /已钉住/);
    assert.match((await stage.verifyOnline()) ?? '', /全程未变/);

    const restore = await stage.stage({
      proposal: proposalOf(BODY, CANDIDATE),
      patched: assetsWith(CANDIDATE),
    });
    assert.match(readFileSync(p.shadow, 'utf8'), /候选正文/);
    assert.doesNotMatch(readFileSync(p.published, 'utf8'), /候选正文/);
    await restore();
    assert.match(readFileSync(p.shadow, 'utf8'), /已发布的正文/);
    assert.equal(fake.puts.length, 2, 'stage + restore 各一次 PUT');
  });

  it('预检发现漂移：不 sync 就拒（带下一步），sync 覆盖后重载且可继续', async () => {
    const p = project();
    const fake = fakeService(p);
    // 本地资产已更新，而映射文件与服务都还是旧正文（sync-remote 的典型场景）
    writeFileSync(
      join(p.dir, 'agents', 'main.md'),
      '---\nname: main\nversion: 1\ndescription: 主 agent\n---\n新正文。\n',
    );
    const config = loadConfig(p.dir);
    const assets = assetsOf(p.dir);
    await assert.rejects(
      () => openRemoteStage({ config, assets, spec: {}, fetchImpl: fake.impl, env: ENV }),
      (e: unknown) =>
        e instanceof HarnessError &&
        e.code === 'config.invalid' &&
        /先 sync-remote 或修映射/.test(e.message),
    );
    const fixed = await openRemoteStage({
      config,
      assets,
      spec: { sync: true },
      fetchImpl: fake.impl,
      env: ENV,
    });
    assert.match(readFileSync(p.published, 'utf8'), /新正文/);
    assert.match(readFileSync(p.author, 'utf8'), /新正文/);
    assert.equal(fake.puts.length, 1);
    assert.equal(fixed.canStage('agent:main'), true);
  });

  it('allowStaging 关着时写路径被拒，只读路径（needsStaging:false）放行', async () => {
    const p = project({ allowStaging: false });
    const fake = fakeService(p);
    const config = loadConfig(p.dir);
    const assets = assetsOf(p.dir);
    await assert.rejects(
      () => openRemoteStage({ config, assets, spec: {}, fetchImpl: fake.impl, env: ENV }),
      (e: unknown) =>
        e instanceof HarnessError && e.code === 'config.invalid' && /allowStaging/.test(e.message),
    );
    const readOnly = await openRemoteStage({
      config,
      assets,
      spec: {},
      needsStaging: false,
      fetchImpl: fake.impl,
      env: ENV,
    });
    assert.equal(readOnly.runner.agent.name, 'remote:main');
  });

  it('配置没有 remote 段、缺凭据 ⇒ config.invalid 且说清缺什么', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'remote-session-'));
    mkdirSync(join(dir, 'agents'), { recursive: true });
    writeFileSync(
      join(dir, 'agents', 'main.md'),
      '---\nname: main\nversion: 1\ndescription: 主 agent\n---\n旧正文。\n',
    );
    const config = loadConfig(dir);
    const assets = assetsOf(dir);
    await assert.rejects(
      () => openRemoteStage({ config, assets, spec: {}, env: ENV }),
      (e: unknown) =>
        e instanceof HarnessError &&
        e.code === 'config.invalid' &&
        /配置里没有 "remote" 段/.test(e.message),
    );
    const p = project();
    await assert.rejects(
      () =>
        openRemoteStage({ config: loadConfig(p.dir), assets: assetsOf(p.dir), spec: {}, env: {} }),
      (e: unknown) =>
        e instanceof HarnessError &&
        e.code === 'config.invalid' &&
        /HARNESS_REMOTE_TOKEN/.test(e.message),
    );
  });

  it('pushRemoteAssets 按覆盖项把资产推到指定槽（发布 vs 金丝雀）', async () => {
    const p = project();
    const fake = fakeService(p);
    const config = loadConfig(p.dir);
    const updated = assetsWith('新正文。');
    // 推到金丝雀槽：只动 shadow 文件
    const remote = await pushRemoteAssets({
      config,
      assets: updated,
      spec: { variant: 'shadow' },
      fetchImpl: fake.impl,
      env: ENV,
    });
    assert.equal(remote.variant, 'shadow');
    assert.match(readFileSync(p.shadow, 'utf8'), /新正文/);
    assert.doesNotMatch(readFileSync(p.published, 'utf8'), /新正文/);
    assert.match(readFileSync(p.author, 'utf8'), /新正文/);
    // 推到已发布槽：动 published，不动 shadow
    await pushRemoteAssets({
      config,
      assets: updated,
      spec: {},
      force: true,
      fetchImpl: fake.impl,
      env: ENV,
    });
    assert.match(readFileSync(p.published, 'utf8'), /新正文/);
    assert.ok(fake.puts.includes(p.shadow) && fake.puts.includes(p.published));
  });
});
