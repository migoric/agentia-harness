/**
 * 判据 1 的**产物侧**复核：影子期线上（已发布）摘要变了就必须抛。
 *
 * 这一条只能在「真的有一次写」时才看得出真假，而 `rsi probe` 那类纯判定命令碰不到
 * 网络。所以这里在容器里起一个小 HTTP 服务冒充 `/admin/prompts` + `/admin/reload`，
 * 用 `/app/dist` 里**部署出去的那份** `RemoteStager` 走一遍 stage / restore。
 *
 * 两个模式，缺一不可：
 *
 * - `honourVariant: true`（正常服务）：预检钉住线上、stage 与 restore 之后读数都是
 *   「全程未变」，且线上文件字节不变 —— 这是「通过」的那一半；
 * - `honourVariant: false`（服务忽略 `?variant=`，即变体名没配/服务太老/前缀为空）：
 *   stage 必须**抛错**并明说结论作废，同时把线上那份写回去。这是「抓得住」的那一半。
 *
 * 只测一个模式等于什么都没测：只测第一个，代码删掉守卫也能全绿；只测第二个，
 * 一个「永远抛错」的实现同样满分。
 *
 * **不调模型、零成本**：stage/restore 只写提示词文件并重载，评测一步都没走。
 */

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// 容器里是 `/app`；本机预演时用 APP_DIR 指到本地 dist 的上一层
const APP = process.env.APP_DIR ?? '/app';

const { loadConfig } = await import(`${APP}/dist/config/index.js`);
const { bodyDigest } = await import(`${APP}/dist/rsi/verify/prompt-wire.js`);
const { RemoteStager } = await import(`${APP}/dist/rsi/verify/remote.js`);
const PUBLISHED = '线上那份正文。';
const CANDIDATE = '候选正文。';
const PROPOSAL = {
  id: 'p-online',
  modeId: 'm',
  kind: 'wrong_answer',
  rationale: '产物侧复核',
  patch: { target: 'agent:main', before: PUBLISHED, after: CANDIDATE },
  layer: 'L1',
};

let bad = 0;
const say = (ok, name, detail) => {
  console.log(`${ok ? 'ok   ' : 'FAIL '}${name}${ok || detail === undefined ? '' : ` → ${detail}`}`);
  if (!ok) bad += 1;
};

/** 一份最小工程：作者副本 / 线上那份 / 影子槽是三个不同的文件（跨机部署的常态） */
function project() {
  const dir = mkdtempSync(join(tmpdir(), 'online-'));
  mkdirSync(join(dir, 'agents'), { recursive: true });
  mkdirSync(join(dir, 'author'), { recursive: true });
  mkdirSync(join(dir, 'svc', 'variants', 'shadow'), { recursive: true });
  const author = join(dir, 'author', 'main.md');
  const published = join(dir, 'svc', 'main.md');
  const shadow = join(dir, 'svc', 'variants', 'shadow', 'main.md');
  for (const f of [author, published, shadow]) writeFileSync(f, `---\nname: main\n---\n${PUBLISHED}\n`);
  writeFileSync(join(dir, 'agents', 'main.md'), `---\nname: main\n---\n${PUBLISHED}\n`);
  return { dir, author, published, shadow };
}

const digestOfFile = (file) => bodyDigest(readFileSync(file, 'utf8').split(/^---$/m).slice(2).join('---').trim());

/** 冒充服务：`honourVariant` 为假时照旧把 PUT 写进已发布那份（三种配错的共同表现） */
function fakeService(files, state) {
  const server = createServer((req, res) => {
    const url = req.url ?? '';
    const target = state.honourVariant && url.includes('variant=shadow') ? files.shadow : files.published;
    const send = (obj) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'GET') {
      send({ agents: [{ agent: 'main', prompt: { digest: digestOfFile(target) } }] });
      return;
    }
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      if (req.method === 'PUT') {
        const { text } = JSON.parse(body || '{}');
        writeFileSync(target, text ?? '');
      }
      send({ ok: true, changed: [], unchanged: [] });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

const assetsOf = (body) => ({
  skills: [],
  agents: [{ kind: 'agent', name: 'main', version: '1', description: 'x', body }],
  fingerprint: 'set',
});

const remoteOf = (file) => ({
  url: `http://127.0.0.1:0`,
  tokenEnv: 'HARNESS_REMOTE_TOKEN',
  prompts: { 'agent:main': file },
  allowStaging: true,
  variant: 'shadow',
  reloadPath: '/admin/reload',
  promptsPath: '/admin/prompts',
});

async function withService(honourVariant, fn) {
  const files = project();
  const state = { honourVariant };
  const { server, port } = await fakeService(files, state);
  try {
    return await fn(files, port);
  } finally {
    server.close();
  }
}

const stagerOf = (files, port) =>
  new RemoteStager({
    config: loadConfig(files.dir),
    remote: { ...remoteOf(files.author), url: `http://127.0.0.1:${port}` },
    env: { HARNESS_REMOTE_TOKEN: 'k' },
  });

console.log(`构建身份: ${readFileSync(`${APP}/dist/BUILD`, 'utf8').trim()}`);
console.log();

// 1) 正常服务：钉住 → 全程未变
await withService(true, async (files, port) => {
  const stager = stagerOf(files, port);
  const publishedBefore = readFileSync(files.published, 'utf8');
  await stager.preflight();
  const pinned = stager.online?.pinnedNote();
  say(pinned === `线上（已发布）摘要已钉住：main ${bodyDigest(PUBLISHED)}`, '预检就把线上摘要钉住', pinned);
  const { restore } = await stager.stage(PROPOSAL, assetsOf(CANDIDATE));
  await restore();
  const after = await stager.online?.verify();
  say(after === `线上（已发布）摘要全程未变：main ${bodyDigest(PUBLISHED)}`, 'stage + restore 后线上未变', after);
  say(
    readFileSync(files.published, 'utf8') === publishedBefore,
    '线上文件字节不变（影子槽才是被写的那个）',
    '线上那份被改动了',
  );
  say(readFileSync(files.shadow, 'utf8').includes(PUBLISHED), '影子槽已被 restore 还原');
});

// 2) 服务忽略 ?variant=：必须抛错，且把线上写回去
await withService(false, async (files, port) => {
  const stager = stagerOf(files, port);
  const publishedBefore = readFileSync(files.published, 'utf8');
  await stager.preflight();
  let message;
  try {
    await stager.stage(PROPOSAL, assetsOf(CANDIDATE));
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  }
  say(
    message !== undefined && message.includes('线上（已发布）的提示词在影子期被改动了'),
    '候选落到线上时 stage 抛错（结论作废）',
    message === undefined ? '没有抛错 —— 这一轮的采纳结论会建在未验证的正文上' : message.slice(0, 80),
  );
  say(message?.includes('结论作废') === true, '报错明说这一轮不能算数');
  say(
    readFileSync(files.published, 'utf8') === publishedBefore,
    '中止路径把线上写回原字节',
    '线上仍是候选',
  );
});

console.log();
if (bad === 0) {
  console.log('结论: 全部通过（rc=0）');
  process.exit(0);
}
console.log(`结论: 有 ${bad} 条 FAIL`);
process.exit(1);
