#!/usr/bin/env node
/**
 * 跨仓契约的端到端核对：**真实 agentia-service + 本仓的 RemoteStager**。
 *
 * 两个仓各自的测试都只覆盖自己那一半 —— 本仓对着假服务（自造的 digest/路由），
 * service 对着假 harness。于是真正会漂的是**两者之间的契约**：
 *
 *   - 正文指纹的算法（`sha256(trim(body))` 前 12 位）：两边不一致 ⇒ 预检永远报漂移；
 *   - `?variant=` 的语义（写哪张表、读哪张表）与「缺哪份回落到已发布」；
 *   - `/admin/reload` 之后 `GET` 就能读到新 digest（原子换表，不是「下次启动才生效」）。
 *
 * 这三条任何一条坏了，两边测试都还是绿的。所以这个脚本真起一个服务、真走 HTTP，
 * 按判据 1 / 2 的顺序读两次表。
 *
 * 用法：
 *
 *   npm run e2e:variant                     # 默认取 ../agentia-service
 *   SERVICE_DIR=/path/to/agentia-service npm run e2e:variant
 *
 * **不调模型、零成本**：stage/restore 只写提示词文件并重载，评测一步都没走；
 * 服务侧也不需要模型凭据（没有 A2A 请求）。
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const SERVICE_DIR = resolve(process.env.SERVICE_DIR ?? join(ROOT, '..', 'agentia-service'));
const PORT = Number(process.env.E2E_PORT ?? 18091);
const BASE = `http://127.0.0.1:${PORT}`;
const PUBLISHED = '线上那份正文。';
const CANDIDATE = '候选正文。';

let bad = 0;
const say = (ok, name, detail) => {
  console.log(
    `${ok ? 'ok   ' : 'FAIL '}${name}${ok || detail === undefined ? '' : ` → ${detail}`}`,
  );
  if (!ok) bad += 1;
};

if (!existsSync(join(SERVICE_DIR, 'src', 'main.ts'))) {
  console.error(
    `找不到 service 仓：${SERVICE_DIR}\n` +
      '  用 SERVICE_DIR=<agentia-service 路径> 指定（它需要已装依赖，脚本用 tsx 直接跑源码）',
  );
  process.exit(2);
}

/* 两套临时工程：服务读的那份（含变体槽）与 harness 侧的作者副本。
   两者**不是同一个文件** —— 跨机部署下这是常态，把它们当成同一路径会让
   「线上字节不变」这条断言失去意义。 */
const svc = mkdtempSync(join(tmpdir(), 'e2e-svc-'));
const harness = mkdtempSync(join(tmpdir(), 'e2e-harness-'));
for (const d of [
  join(svc, 'variants', 'shadow'),
  join(harness, 'agents'),
  join(harness, 'author'),
]) {
  mkdirSync(d, { recursive: true });
}
const body = `---\nname: report\n---\n${PUBLISHED}\n`;
for (const f of [
  join(svc, 'report.md'),
  join(svc, 'variants', 'shadow', 'report.md'),
  join(harness, 'agents', 'report.md'),
  join(harness, 'author', 'report.md'),
]) {
  writeFileSync(f, body);
}
writeFileSync(
  join(svc, 'service.json'),
  JSON.stringify(
    {
      server: { port: PORT, host: '127.0.0.1' },
      auth: { mode: 'none' },
      store: { dsn: 'memory' },
      agents: [{ id: 'report', default: true, prompt: 'report.md' }],
      intent: { enabled: false },
      variants: { shadow: { tenants: ['eval-'], description: 'RSI 影子槽（e2e）' } },
    },
    null,
    2,
  ),
);

const service = spawn(
  process.execPath,
  ['--import', 'tsx', 'src/main.ts', '--config', join(svc, 'service.json')],
  { cwd: SERVICE_DIR, stdio: ['ignore', 'pipe', 'pipe'] },
);
let serviceLog = '';
service.stdout.on('data', (c) => {
  serviceLog += c;
});
service.stderr.on('data', (c) => {
  serviceLog += c;
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUp() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${BASE}/admin/prompts`, { signal: AbortSignal.timeout(1000) });
      if (r.ok) return true;
    } catch {
      // 还没起来
    }
    await sleep(250);
  }
  return false;
}

/** 读一张表：`undefined` = 已发布那份，`'shadow'` = 变体槽 */
async function digests(variant) {
  const q = variant === undefined ? '' : `?variant=${variant}`;
  const res = await fetch(`${BASE}/admin/prompts${q}`);
  if (!res.ok) throw new Error(`GET /admin/prompts${q} → ${res.status}`);
  const json = await res.json();
  return Object.fromEntries((json.agents ?? []).map((a) => [a.agent, a.prompt?.digest]));
}

try {
  if (!(await waitUp())) {
    console.error(`service 没起来（${BASE}）：\n${serviceLog.slice(-2000)}`);
    process.exit(2);
  }

  // 从构建产物导入：验的是「部署出去的那份」而不是源码
  const { loadConfig } = await import(join(ROOT, 'dist', 'config', 'index.js'));
  const { bodyDigest } = await import(join(ROOT, 'dist', 'rsi', 'verify', 'prompt-wire.js'));
  const { RemoteStager } = await import(join(ROOT, 'dist', 'rsi', 'verify', 'remote.js'));
  if (!existsSync(join(ROOT, 'dist', 'cli.js'))) {
    console.error('没有 dist：先 npm run build（这个脚本刻意验产物，不验源码）');
    process.exit(2);
  }

  const stager = new RemoteStager({
    config: loadConfig(harness),
    remote: {
      url: BASE,
      tokenEnv: 'HARNESS_REMOTE_TOKEN',
      prompts: { 'agent:report': join(harness, 'author', 'report.md') },
      allowStaging: true,
      variant: 'shadow',
      reloadPath: '/admin/reload',
      promptsPath: '/admin/prompts',
    },
    env: { HARNESS_REMOTE_TOKEN: 'e2e' },
  });

  // 三处 digest 必须同一个算法：服务报的、harness 算的、映射文件算的
  const pre = await stager.preflight();
  say(pre.ok, '预检三方一致（服务影子表 = 映射文件 = harness 资产）', JSON.stringify(pre.rows));
  say(
    stager.online?.pinnedNote() === `线上（已发布）摘要已钉住：report ${bodyDigest(PUBLISHED)}`,
    '判据 1：基线已钉住线上那张表',
    stager.online?.pinnedNote(),
  );

  const before = await digests();
  const { restore } = await stager.stage(
    {
      id: 'p-e2e',
      modeId: 'm',
      kind: 'wrong_answer',
      rationale: '跨仓契约',
      patch: { target: 'agent:report', before: PUBLISHED, after: CANDIDATE },
      layer: 'L1',
    },
    {
      skills: [],
      agents: [{ kind: 'agent', name: 'report', version: '1', description: 'x', body: CANDIDATE }],
      fingerprint: 'set',
    },
  );
  const during = await digests();
  const duringShadow = await digests('shadow');
  say(
    duringShadow.report === bodyDigest(CANDIDATE),
    '判据 2：影子表 digest = 候选（服务真的换表了）',
    `${duringShadow.report} vs ${bodyDigest(CANDIDATE)}`,
  );
  say(
    during.report === before.report,
    '判据 1：stage 期间线上 digest 未变',
    `${before.report} → ${during.report}`,
  );

  await restore();
  const after = await digests();
  const afterShadow = await digests('shadow');
  say(after.report === before.report, '还原后线上仍是基线', `${before.report} → ${after.report}`);
  say(afterShadow.report === before.report, '还原后影子槽回到基线', String(afterShadow.report));
  say(
    (await stager.online?.verify()) ===
      `线上（已发布）摘要全程未变：report ${bodyDigest(PUBLISHED)}`,
    '判据 1：收工读数',
  );
  // 线上文件本身：服务是「按租户选快照」，不是「复制两份再切流量」
  say(
    readFileSync(join(svc, 'report.md'), 'utf8') === body,
    '线上那份文件字节不变（写的是 variants/shadow 下那份）',
  );
} finally {
  service.kill('SIGTERM');
}

console.log(bad === 0 ? '\n结论: 全部通过（rc=0）' : `\n结论: ${bad} 条 FAIL`);
process.exit(bad === 0 ? 0 : 1);
