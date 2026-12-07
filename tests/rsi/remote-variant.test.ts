/**
 * 远程 staging 的**变体槽**（`remote.variant`）。
 *
 * 语义变化只有一句话：候选不再覆盖线上唯一那份提示词，而是写到服务的
 * `variants/<名字>/…` 下，只有命中该变体租户的请求会跑到它。对应的接线是三条：
 * 写（PUT）带 `?variant=`、核对（GET）读同一张表、预检（GET）也读同一张表。
 *
 * 三条都必须测：写 A 读 B 是最隐蔽的一种错 —— 它不会报错，只会让「候选已生效」
 * 这句判据永远为假（于是每轮都被判无效），或者在线上一份恰好等于候选时**假通过**。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { AssetSet } from '../../src/assets/types.js';
import type { RemoteConfig } from '../../src/config/index.js';
import { loadConfig } from '../../src/config/index.js';
import { readRemote } from '../../src/config/remote.js';
import { bodyDigest, variantQuery } from '../../src/rsi/verify/prompt-wire.js';
import { RemoteStager } from '../../src/rsi/verify/remote.js';

const PUBLISHED = '线上那份正文。';
const CANDIDATE = '候选正文。';

function project(): { dir: string; author: string; published: string; shadow: string } {
  const dir = mkdtempSync(join(tmpdir(), 'remote-variant-'));
  mkdirSync(join(dir, 'agents'), { recursive: true });
  mkdirSync(join(dir, 'author'), { recursive: true });
  mkdirSync(join(dir, 'svc', 'variants', 'shadow'), { recursive: true });
  // harness 侧的**作者副本**：与服务上任何一份都不是同一个文件。跨机部署下这是常态，
  // 而把它和线上那份当成同一个路径会让「线上一字不动」这条断言失去意义
  const author = join(dir, 'author', 'main.md');
  const published = join(dir, 'svc', 'main.md');
  const shadow = join(dir, 'svc', 'variants', 'shadow', 'main.md');
  writeFileSync(published, `---\nname: main\n---\n${PUBLISHED}\n`);
  // 影子槽先存在（RSI 还没写过它）：内容是已发布那份 ⇒ digest 相同
  writeFileSync(shadow, `---\nname: main\n---\n${PUBLISHED}\n`);
  writeFileSync(author, `---\nname: main\n---\n${PUBLISHED}\n`);
  // harness 侧的资产：与影子槽一致（预检的第三段对账）
  writeFileSync(join(dir, 'agents', 'main.md'), `---\nname: main\n---\n${PUBLISHED}\n`);
  return { dir, author, published, shadow };
}

function remoteOf(file: string, variant?: string): RemoteConfig {
  return {
    url: 'http://svc',
    tokenEnv: 'HARNESS_REMOTE_TOKEN',
    prompts: { 'agent:main': file },
    allowStaging: true,
    ...(variant !== undefined ? { variant } : {}),
    reloadPath: '/admin/reload',
    promptsPath: '/admin/prompts',
  };
}

/** 假服务：按 URL 里的 `variant=` 选文件；同时把收到的 URL 记下来供断言 */
function fakeService(files: { published: string; shadow: string }): {
  impl: (url: string, init?: RequestInit) => Promise<Response>;
  urls: Array<{ method: string; url: string }>;
} {
  const urls: Array<{ method: string; url: string }> = [];
  const digestOfFile = (file: string): string => {
    const text = readFileSync(file, 'utf8');
    const body = text.split(/^---$/m).slice(2).join('---').trim();
    return bodyDigest(body);
  };
  const targetOf = (url: string): string =>
    url.includes('variant=shadow') ? files.shadow : files.published;
  return {
    urls,
    impl: async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      urls.push({ method, url });
      if (method === 'GET') {
        return new Response(
          JSON.stringify({
            agents: [{ agent: 'main', prompt: { digest: digestOfFile(targetOf(url)) } }],
          }),
          { status: 200 },
        );
      }
      if (method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { text?: string };
        writeFileSync(targetOf(url), body.text ?? '');
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, changed: [], unchanged: [] }), {
        status: 200,
      });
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
        model: undefined,
        tools: [],
        toolsDeclared: false,
        businessTools: [],
        businessToolsDeclared: false,
        maxIterations: undefined,
        maxCostUsd: undefined,
        subagents: [],
      },
    ],
    fingerprint: 'set',
  } as unknown as AssetSet;
}

describe('remote.variant：候选写进影子槽', () => {
  it('stage 带 ?variant=，只改影子那份，线上那份字节不变', async () => {
    const { dir, author, published, shadow } = project();
    const publishedBefore = readFileSync(published, 'utf8');
    const fake = fakeService({ published, shadow });
    const stager = new RemoteStager({
      config: loadConfig(dir),
      remote: remoteOf(author, 'shadow'),
      fetchImpl: fake.impl,
      env: { HARNESS_REMOTE_TOKEN: 'k' },
    });

    const { restore } = await stager.stage(
      {
        id: 'p-v',
        modeId: 'm',
        kind: 'wrong_answer',
        rationale: 'r',
        patch: { target: 'agent:main', before: PUBLISHED, after: CANDIDATE },
        layer: 'L1',
      },
      assetsWith(CANDIDATE),
    );

    // 写的和读的都带 variant；线上的 PUT 一次都不该出现
    const variantCalls = fake.urls.filter((u) => u.url.includes('variant=shadow'));
    assert.ok(
      variantCalls.some((u) => u.method === 'PUT'),
      '写入必须带 variant',
    );
    assert.ok(
      variantCalls.some((u) => u.method === 'GET'),
      '核对必须带 variant',
    );
    assert.equal(
      fake.urls.filter((u) => u.method === 'PUT' && !u.url.includes('variant=')).length,
      0,
      '不许写线上那份',
    );

    // 只有影子文件变了
    assert.match(readFileSync(shadow, 'utf8'), /候选正文/);
    assert.equal(readFileSync(published, 'utf8'), publishedBefore, '线上那份必须一字不动');

    // 还原同样只动影子
    await restore();
    assert.match(readFileSync(shadow, 'utf8'), /线上那份正文/);
    assert.equal(readFileSync(published, 'utf8'), publishedBefore);
  });

  it('预检读影子表：线上与影子不同时，仍能对账通过（它比的是影子）', async () => {
    const { dir, author, published, shadow } = project();
    // 让线上那份变成另一个版本：配了变体时，预检不该因为它而失败
    writeFileSync(published, `---\nname: main\n---\n线上另一版。\n`);
    const fake = fakeService({ published, shadow });
    const stager = new RemoteStager({
      config: loadConfig(dir),
      remote: remoteOf(author, 'shadow'),
      fetchImpl: fake.impl,
      env: { HARNESS_REMOTE_TOKEN: 'k' },
    });
    const pre = await stager.preflight();
    assert.equal(pre.ok, true, `预检应通过，实得：${JSON.stringify(pre.rows)}`);
    assert.equal(fake.urls[0]?.url.includes('variant=shadow'), true);
  });

  it('不配 variant 时 query 是空串（现行为一个字都不变）', () => {
    assert.equal(variantQuery(remoteOf('/tmp/x.md')), '');
    assert.equal(variantQuery(remoteOf('/tmp/x.md', 'shadow')), '?variant=shadow');
    // 路径自带 query 时要拼 `&`，否则 URL 坏掉
    const withQuery: RemoteConfig = {
      ...remoteOf('/tmp/x.md', 'shadow'),
      promptsPath: '/admin/prompts?tenant=ops',
    };
    assert.equal(variantQuery(withQuery), '&variant=shadow');
  });

  it('remote.variant 的字符集校验：进文件路径的东西不许乱写', () => {
    const ok = readRemote(
      { url: 'http://svc', prompts: { 'agent:main': 'x.md' }, variant: 'shadow' },
      '/tmp',
    );
    assert.equal(ok.remote?.variant, 'shadow');
    // `../x` 会写到 promptsDir 外面：服务侧也是同一套字符集，两边必须一致
    assert.throws(() =>
      readRemote({ url: 'http://svc', prompts: { 'agent:main': 'x.md' }, variant: '../x' }, '/tmp'),
    );
    // 不写就还是不写：不能默认给一个变体名，否则「配不配都一样」会静默改变行为
    const none = readRemote({ url: 'http://svc', prompts: { 'agent:main': 'x.md' } }, '/tmp');
    assert.equal(none.remote?.variant, undefined);
  });
});
