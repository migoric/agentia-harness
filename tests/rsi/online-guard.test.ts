/**
 * 判据 1：影子期线上（已发布）那张表的 digest **一个字都不许变**。
 *
 * 两条路径都要测，因为它们失败的方式不同：
 *
 * - **纯函数那半边**（`compareTables`）错在「漏了新增/消失的 agent」—— 那种漂移不会
 *   体现在任何一条已有 digest 上，而线上恰恰可能多出/少掉一个 agent；
 * - **接到 stager 上的那半边**错在「钉住的时点」。基线若在写之后才钉，一轮开跑前线上
 *   就已经是候选时会把「本来就那样」读成「全程未变」，这条判据就成了摆设。
 *
 * 最关键的用例是第三个：服务端**忽略 `?variant=`**（变体名没配 / 服务 < 0.4.0 /
 * 前缀为空）。这时 `assertLive` 会通过（它读的就是被写坏的那张表），只有这一条能抓住。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { AssetSet } from '../../src/assets/types.js';
import type { RemoteConfig } from '../../src/config/index.js';
import { loadConfig } from '../../src/config/index.js';
import { compareTables, PublishedGuard } from '../../src/rsi/verify/online-guard.js';
import { bodyDigest } from '../../src/rsi/verify/prompt-wire.js';
import { RemoteStager } from '../../src/rsi/verify/remote.js';

const PUBLISHED = '线上那份正文。';
const CANDIDATE = '候选正文。';

function snap(pairs: Record<string, string | undefined>): Map<string, string | undefined> {
  return new Map(Object.entries(pairs));
}

describe('判据 1：线上摘要不变（compareTables）', () => {
  it('完全相同时没有漂移', () => {
    assert.deepEqual(compareTables(snap({ a: '1', b: '2' }), snap({ a: '1', b: '2' })), []);
  });

  it('改正文、新增 agent、消失 agent 都算漂移', () => {
    const drift = compareTables(snap({ a: '1', b: '2' }), snap({ a: '9', b: '2', c: '3' }));
    assert.deepEqual(drift, [
      { agent: 'a', before: '1', after: '9' },
      { agent: 'c', before: undefined, after: '3' },
    ]);
    // 「消失」单独一条断言：它的 `after` 是 undefined，与「改成别的值」不是同一类事故
    const gone = compareTables(snap({ a: '1' }), snap({}));
    assert.deepEqual(gone, [{ agent: 'a', before: '1', after: undefined }]);
  });
});

describe('判据 1：PublishedGuard 的读数与报错', () => {
  it('没钉过时什么都不做（也不读表）', async () => {
    let reads = 0;
    const guard = new PublishedGuard(async () => {
      reads += 1;
      return snap({ main: 'a' });
    });
    await guard.check();
    assert.equal(reads, 0, '没钉过就没有可比的对象，不该白发一次请求');
    assert.equal(guard.pinnedNote(), undefined);
    assert.equal(await guard.verify(), undefined);
  });

  it('钉住后读数带 digest；变了就抛，报错要说清下一步', async () => {
    let table = snap({ main: 'aaa', triage: 'bbb' });
    const guard = new PublishedGuard(async () => table);
    await guard.pin();
    assert.equal(guard.pinnedNote(), '线上（已发布）摘要已钉住：main aaa / triage bbb');
    assert.equal(await guard.verify(), '线上（已发布）摘要全程未变：main aaa / triage bbb');

    table = snap({ main: 'ccc', triage: 'bbb' });
    await assert.rejects(guard.verify(), (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.match(msg, /线上（已发布）的提示词在影子期被改动了/);
      assert.match(msg, /main: aaa → ccc/);
      assert.match(msg, /结论作废/);
      // 报错唯一的读者是「刚看到一轮白跑了」的人：必须给出三种可能原因里的第一种
      assert.match(msg, /variants/);
      assert.match(msg, /不带 \?variant= 读一次 \/admin\/prompts/);
      return true;
    });
  });
});

/** 一份最小工程：作者副本 / 线上那份 / 影子槽三者是**不同的文件**（跨机部署的常态） */
function project(): { dir: string; author: string; published: string; shadow: string } {
  const dir = mkdtempSync(join(tmpdir(), 'online-guard-'));
  mkdirSync(join(dir, 'agents'), { recursive: true });
  mkdirSync(join(dir, 'author'), { recursive: true });
  mkdirSync(join(dir, 'svc', 'variants', 'shadow'), { recursive: true });
  const author = join(dir, 'author', 'main.md');
  const published = join(dir, 'svc', 'main.md');
  const shadow = join(dir, 'svc', 'variants', 'shadow', 'main.md');
  for (const f of [author, published, shadow]) {
    writeFileSync(f, `---\nname: main\n---\n${PUBLISHED}\n`);
  }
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

/**
 * 假服务。`honourVariant: false` 模拟**最危险的那一种坏**：它收到 `?variant=` 也照旧
 * 写已发布那份（变体名没配、服务太老、租户前缀为空，三种原因在客户端看起来一样）。
 */
function fakeService(
  files: { published: string; shadow: string },
  opts: { honourVariant: boolean },
): {
  impl: (url: string, init?: RequestInit) => Promise<Response>;
  urls: Array<{ method: string; url: string }>;
} {
  const urls: Array<{ method: string; url: string }> = [];
  const digestOf = (file: string): string => {
    const text = readFileSync(file, 'utf8');
    const body = text.split(/^---$/m).slice(2).join('---').trim();
    return bodyDigest(body);
  };
  const targetOf = (url: string): string =>
    opts.honourVariant && url.includes('variant=shadow') ? files.shadow : files.published;
  return {
    urls,
    impl: async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      urls.push({ method, url });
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
        writeFileSync(targetOf(url), body.text ?? '');
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  };
}

function assetsWith(body: string): AssetSet {
  return {
    skills: [],
    agents: [{ kind: 'agent', name: 'main', version: '1', description: 'x', body }],
    fingerprint: 'set',
  } as unknown as AssetSet;
}

const PROPOSAL = {
  id: 'p-on',
  modeId: 'm',
  kind: 'wrong_answer' as const,
  rationale: 'r',
  patch: { target: 'agent:main', before: PUBLISHED, after: CANDIDATE },
  layer: 'L1' as const,
};

describe('判据 1：接到 RemoteStager 上', () => {
  it('预检就把线上钉住，之后每次写都核一次（读数可打印）', async () => {
    const { dir, author, published, shadow } = project();
    const fake = fakeService({ published, shadow }, { honourVariant: true });
    const stager = new RemoteStager({
      config: loadConfig(dir),
      remote: remoteOf(author, 'shadow'),
      fetchImpl: fake.impl,
      env: { HARNESS_REMOTE_TOKEN: 'k' },
    });

    await stager.preflight();
    assert.equal(
      stager.online?.pinnedNote(),
      `线上（已发布）摘要已钉住：main ${bodyDigest(PUBLISHED)}`,
    );

    const { restore } = await stager.stage(PROPOSAL, assetsWith(CANDIDATE));
    await restore();
    assert.equal(
      await stager.online?.verify(),
      `线上（已发布）摘要全程未变：main ${bodyDigest(PUBLISHED)}`,
    );
    // 钉住 1 次 + stage 之后 1 次 + restore 之后 1 次：少一次就有一段窗口没人看
    const reads = fake.urls.filter((u) => u.method === 'GET' && !u.url.includes('variant='));
    assert.ok(reads.length >= 3, `线上表至少读 3 次（实得 ${reads.length}）`);
  });

  it('服务端忽略 ?variant=（候选被写进线上）时 stage 抛错，并把线上还原', async () => {
    const { dir, author, published, shadow } = project();
    const publishedBefore = readFileSync(published, 'utf8');
    const fake = fakeService({ published, shadow }, { honourVariant: false });
    const stager = new RemoteStager({
      config: loadConfig(dir),
      remote: remoteOf(author, 'shadow'),
      fetchImpl: fake.impl,
      env: { HARNESS_REMOTE_TOKEN: 'k' },
    });
    await stager.preflight();

    await assert.rejects(stager.stage(PROPOSAL, assetsWith(CANDIDATE)), (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      // 这一句就是「候选没生效」与「线上被改掉」的分水岭：assertLive 在这里是**通过**的
      assert.match(msg, /线上（已发布）的提示词在影子期被改动了/);
      assert.match(msg, /main: \w+ → \w+/);
      return true;
    });
    // 失败要收干净：候选已经落到线上，中止路径必须把它写回去（否则下一轮的基线是脏的）
    assert.equal(readFileSync(published, 'utf8'), publishedBefore, '中止时线上那份必须还原');
  });

  it('不配 variant 时没有这条判据，也不多发请求', async () => {
    const { dir, author, published, shadow } = project();
    const fake = fakeService({ published, shadow }, { honourVariant: false });
    const stager = new RemoteStager({
      config: loadConfig(dir),
      remote: remoteOf(author),
      fetchImpl: fake.impl,
      env: { HARNESS_REMOTE_TOKEN: 'k' },
    });
    await stager.preflight();
    assert.equal(stager.online, undefined, '单槽模式下改线上就是它的工作，这条判据不适用');
    assert.equal(fake.urls.filter((u) => u.method === 'GET').length, 1, '没配变体时预检只读一张表');
  });
});
