#!/usr/bin/env node
/**
 * 离线 e2e：用本地假端点（`scripts/fake-anthropic.mjs`）把**真实客户端路径**跑一遍。
 *
 * 为什么单独有这个脚本：`npm test` 里的客户端全是注入的 `scriptedClient`，与
 * `createAnthropicClient()` 之间隔着 fetch、SSE 拼装、重试退避、usage→成本 换算。
 * 那层代码此前只能靠读代码相信。这里把它放到真的 HTTP 上跑，并顺手把几条只在
 * 异常路径上才走的分支（500 退避重试、429 retry-after、流被截断、超时）也点一遍。
 *
 * 它不能替代真实模型的验证：提示词写得好不好、工具选得对不对，假端点答不了。
 *
 * 用法：`node scripts/offline-e2e.mjs`（需先 `npm run build` —— 脚本自己会核对
 * `dist/` 是否比 `src/` 新，旧的直接报错，免得静默测旧代码还全绿）
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = new URL('../dist/cli.js', import.meta.url).pathname;
const FAKE = new URL('./fake-anthropic.mjs', import.meta.url).pathname;

const results = [];
let nextPort = 8801;

/** 起假端点并等到它就绪 —— 不 sleep 猜，读它吐的 `ready <port>` */
async function startFake(args = []) {
  const port = nextPort++;
  const child = spawn(process.execPath, [FAKE, '--port', String(port), ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stderr = [];
  child.stderr.on('data', (c) => stderr.push(c.toString()));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`假端点未在 5s 内就绪: ${stderr.join('')}`)),
      5000,
    );
    child.stdout.on('data', (c) => {
      if (c.toString().includes('ready')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`假端点退出 code=${code}: ${stderr.join('')}`));
    });
  });
  return {
    url: `http://127.0.0.1:${port}`,
    stop: () => {
      child.kill('SIGTERM');
    },
    log: () => stderr.join(''),
  };
}

/**
 * 跑 CLI，返回 { code, out, json }。
 *
 * `clean: true` 表示**不**从环境变量给端点/凭据 —— 用来证明「配置 + .env」这条
 * 真实用户路径自己就能走通（不借开发机上可能存在的 ANTHROPIC_* 变量）。
 */
function cli(args, { root, base, clean = false }) {
  const env = { ...process.env };
  if (clean) {
    delete env.ANTHROPIC_BASE_URL;
    delete env.ANTHROPIC_API_KEY;
  } else {
    env.ANTHROPIC_BASE_URL = base;
    env.ANTHROPIC_API_KEY = 'fake-key';
  }
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args, '--root', root], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = [];
    child.stdout.on('data', (c) => out.push(c.toString()));
    child.stderr.on('data', (c) => out.push(c.toString()));
    child.on('close', (code) => {
      const text = out.join('');
      let parsed;
      if (args.includes('--json')) {
        // `--json` 是**美化过的多行** JSON（不是单行），所以从第一个定界符取到最后一个。
        // 数组要按 `[`/`]` 切：`rsi ledger --json` 返回的是数组，按 `{`/`}` 切会切出
        // `{...}, {...}` 这种非法 JSON，解析失败后被静默吞成 undefined —— 断言于是
        // 变成「账本是空的」，而账本其实是好的（这个坑踩过一次）
        const open = text.indexOf('[');
        const openObj = text.indexOf('{');
        const isArray = open !== -1 && (openObj === -1 || open < openObj);
        const start = isArray ? open : openObj;
        const end = isArray ? text.lastIndexOf(']') : text.lastIndexOf('}');
        if (start !== -1 && end > start) {
          try {
            parsed = JSON.parse(text.slice(start, end + 1));
          } catch {
            parsed = undefined;
          }
        }
      }
      resolve({ code, out: text, json: parsed });
    });
  });
}

function check(name, ok, detail) {
  results.push({ name, ok, detail });
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n      ${detail}`}\n`);
}

/**
 * `dist/` 必须比 `src/` 新 —— 否则这一轮测的是**旧代码**。
 *
 * 为什么这不是「顺手加个校验」：忘了 build 的失败方式不是报错，而是**全绿**。它给出
 * 的是「刚改的没问题」的错觉，而这个脚本的价值全部建立在「它跑的是现在这份源码」上。
 * 与 `--max-cost` 在未定价模型上静默失效（后来用 `blind` 停机治好）同一类问题：
 * **不确定就红**。CI 里天然满足（`check` 含 build 且在同一步之后跑），本地是高频陷阱。
 */
function assertFresh() {
  const walk = (dir) =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = join(dir, e.name);
      return e.isDirectory() ? walk(full) : [full];
    });
  const src = new URL('../src', import.meta.url).pathname;
  const newest = Math.max(...walk(src).map((f) => statSync(f).mtimeMs));
  let built;
  try {
    built = statSync(CLI).mtimeMs;
  } catch {
    throw new Error(`找不到 ${CLI} —— 先 npm run build`);
  }
  if (newest > built) {
    throw new Error(
      `dist/ 比 src/ 旧（src 最新改动 ${new Date(newest).toISOString()}，` +
        `dist/cli.js ${new Date(built).toISOString()}）—— 先 npm run build，` +
        '否则这轮测的是旧代码，而它会全绿',
    );
  }
}

assertFresh();

function project() {
  const root = mkdtempSync(join(tmpdir(), 'harness-offline-'));
  const init = spawn(process.execPath, [CLI, 'init', root], { stdio: 'ignore' });
  return new Promise((resolve, reject) => {
    init.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`init 失败 code=${code}`));
        return;
      }
      // 显式钉一个**非缺省**模型名：既让成本断言不随上游价格表漂移，又能抓到
      // 「主 agent 用配置的模型、技能子循环偷偷回落到 claude-opus-5」这种回归
      writeFileSync(
        join(root, 'harness.config.json'),
        `${JSON.stringify(
          {
            appName: 'offline',
            model: 'deepseek-flash',
            pricing: { 'deepseek-flash': { in: 5, out: 25 } },
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      resolve(root);
    });
  });
}

// —— 场景 ——

const root = await project();

{
  const fake = await startFake();
  const r = await cli(['run', '把这段话压成三条要点', '--json'], { root, base: fake.url });
  const j = r.json ?? {};
  check(
    'run 正常路径：SSE 拼装 + 技能调用 + 成本读数',
    r.code === 0 && j.ok === true && String(j.stopReason) === 'end_turn' && (j.costUsd ?? 0) > 0,
    `code=${r.code} ok=${j.ok} stop=${j.stopReason} cost=${j.costUsd}\n${r.out}`,
  );
  check(
    'run 命中技能（trace 归因读的是 capability span）',
    Array.isArray(j.skills) && j.skills.includes('example'),
    `skills=${JSON.stringify(j.skills)}`,
  );
  check(
    'run 的 token 计量非零（usage 从流里拼出来的）',
    typeof j.tokens === 'number' && j.tokens > 0,
    `tokens=${j.tokens}`,
  );

  // 真端点上踩出来的：上游 capability loop 继承 client 但不继承 model，
  // 装配层不补的话技能那几回合会挂 claude-opus-5、按 opus 单价记账（40×）
  const traceLines = readFileSync(join(root, '.workspace', 'traces.jsonl'), 'utf8')
    .trim()
    .split('\n');
  const trace = JSON.parse(traceLines.at(-1));
  const turns = trace.spans.filter((s) => s.kind === 'llm.turn');
  check(
    '技能子循环用工程生效模型，不回落到 claude-opus-5',
    turns.length >= 3 && turns.every((s) => s.name === 'deepseek-flash'),
    `turns=${turns.map((s) => s.name).join(', ')}`,
  );
  fake.stop();
}

{
  const fake = await startFake();
  const save = join(root, '.workspace', 'offline-base.json');
  const r = await cli(['eval', '--save', save], { root, base: fake.url });
  const report = JSON.parse(readFileSync(save, 'utf8'));
  check(
    'eval：用例通过、报告落盘、成本入档',
    r.code === 0 && report.passed === 1 && report.total === 1 && report.costUsd > 0,
    `code=${r.code} passed=${report.passed}/${report.total} cost=${report.costUsd}\n${r.out}`,
  );
  check(
    'eval：技能命中统计进报告（RSI 提案要靠它选目标）',
    (report.skillHits ?? []).some((h) => h.target === 'skill:example'),
    `skillHits=${JSON.stringify(report.skillHits)}`,
  );

  // `--repeat` 的 CLI 接线只有这条能覆盖：单测直接调 `aggregateSamples`，绕过了
  // flag 解析、`tuningOf` 透传与 `summarize` 的样本级汇总三处
  const repSave = join(root, '.workspace', 'offline-repeat.json');
  const rep = await cli(['eval', '--repeat', '3', '--save', repSave], { root, base: fake.url });
  const repReport = JSON.parse(readFileSync(repSave, 'utf8'));
  const firstCase = repReport.cases?.[0] ?? {};
  check(
    'eval --repeat 3：每条采 3 次、逐条记样本数、报告带 Wilson 区间',
    rep.code === 0 &&
      repReport.samples === 3 &&
      firstCase.samples === 3 &&
      firstCase.passedSamples === 3 &&
      typeof repReport.passRateLow === 'number' &&
      typeof repReport.passRateHigh === 'number',
    `code=${rep.code} samples=${repReport.samples} case=${JSON.stringify({ s: firstCase.samples, p: firstCase.passedSamples })} ci=${repReport.passRateLow}~${repReport.passRateHigh}\n${rep.out}`,
  );
  check(
    'eval --repeat 3：token 是三次的和，不是平均（报告要能对上账）',
    repReport.tokens === report.tokens * 3,
    `单次=${report.tokens} 三次=${repReport.tokens}`,
  );
  fake.stop();
}

{
  // 并发：只有 ≥2 条用例才真的并发（一条用例时 `--concurrency` 是空转的）
  const fake = await startFake();
  const conc = await project();
  writeFileSync(
    join(conc, 'evals', 'b-second.md'),
    '---\nname: second\nexpect_contains: 要点\n---\n再压一段：把这段话也压成三条要点。\n',
    'utf8',
  );
  const serial = join(conc, '.workspace', 'c1.json');
  const parallel = join(conc, '.workspace', 'c2.json');
  const s1 = await cli(['eval', '--repeat', '2', '--save', serial], { root: conc, base: fake.url });
  const s2 = await cli(['eval', '--concurrency', '2', '--repeat', '2', '--save', parallel], {
    root: conc,
    base: fake.url,
  });
  const r1 = JSON.parse(readFileSync(serial, 'utf8'));
  const r2 = JSON.parse(readFileSync(parallel, 'utf8'));
  check(
    'eval --concurrency 2：结果顺序与串行逐条一致（diff 才是资产差异，不是调度顺序）',
    s1.code === 0 &&
      s2.code === 0 &&
      r2.total === 2 &&
      r1.cases.map((c) => c.name).join() === r2.cases.map((c) => c.name).join(),
    `串行=${r1.cases.map((c) => c.name)} 并发=${r2.cases.map((c) => c.name)}\n${s2.out}`,
  );
  check(
    'eval --concurrency 2 --repeat 2：并发粒度是用例，每条仍采满 2 次',
    r2.cases.every((c) => c.samples === 2) && r2.tokens > 0,
    `samples=${r2.cases.map((c) => c.samples)} tokens=${r2.tokens}\n${s2.out}`,
  );

  // history 的接线只有这里能覆盖：单测直接调 `appendRun`，绕过「eval 结束时记账」
  // 与 flag 解析两处，而「记了但没写进去」正是这类功能最常见的坏法
  const h = await cli(['history', '--json'], { root: conc });
  const hj = h.json ?? {};
  check(
    'history：每次 eval 自动记账，per-case 次数对得上',
    h.code === 0 &&
      hj.runs === 2 &&
      Array.isArray(hj.cases) &&
      hj.cases.length === 2 &&
      hj.cases.every((c) => c.runs === 2),
    `code=${h.code} runs=${hj.runs} cases=${JSON.stringify(
      (hj.cases ?? []).map((c) => `${c.name}:${c.runs}`),
    )}\n${h.out}`,
  );
  rmSync(conc, { recursive: true, force: true });
  fake.stop();
}

{
  const fake = await startFake(['--fail-first', '1']);
  const r = await cli(['run', '压成要点', '--json'], { root, base: fake.url });
  const j = r.json ?? {};
  check(
    '500 一次后重试成功（客户端的指数退避真的在跑）',
    r.code === 0 && j.ok === true,
    `code=${r.code} ok=${j.ok}\n${r.out}\n端点日志:\n${fake.log()}`,
  );
  fake.stop();
}

{
  const fake = await startFake(['--rate-limit-first', '1']);
  const r = await cli(['run', '压成要点', '--json'], { root, base: fake.url });
  check(
    '429 + retry-after 后重试成功（限流窗口被尊重而不是硬撞）',
    r.code === 0 && r.json?.ok === true,
    `code=${r.code}\n${r.out}\n端点日志:\n${fake.log()}`,
  );
  fake.stop();
}

{
  const fake = await startFake(['--truncate']);
  const r = await cli(['run', '压成要点', '--json'], { root, base: fake.url });
  const j = r.json ?? {};
  check(
    '流被截断 ⇒ 判失败而不是把半截当归结（这是最容易被吞的坏结果）',
    r.code === 1 && j.ok === false,
    `code=${r.code} ok=${j.ok} stop=${j.stopReason}\n${r.out}`,
  );
  fake.stop();
}

{
  const fake = await startFake(['--no-usage']);
  const r = await cli(['run', '压成要点', '--json'], { root, base: fake.url });
  const j = r.json ?? {};
  check(
    '端点不报 usage ⇒ costUsd 是 null（「不知道」不是「免费」）',
    j.costUsd === null,
    `costUsd=${JSON.stringify(j.costUsd)}\n${r.out}`,
  );
  check(
    '同一轮要说清病因是「端点没报计量」而不是「没定价」',
    String(j.costNote) === 'unreported',
    `costNote=${JSON.stringify(j.costNote)}\n${r.out}`,
  );
  fake.stop();
}

// 端点走配置 + .env（真实用户路径）：`endpoint.baseURL` 与「key 在哪个变量里」进配置，
// key 只进 .env。全程**不给**环境变量 —— 这条过了才说明桥接真的接上了
{
  const fake = await startFake();
  const cfgRoot = await project();
  writeFileSync(
    join(cfgRoot, 'harness.config.json'),
    `${JSON.stringify(
      {
        appName: 'offline',
        model: 'claude-opus-5',
        endpoint: { baseURL: fake.url, apiKeyEnv: 'DEEPSEEK_API_KEY' },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  writeFileSync(join(cfgRoot, '.env'), 'DEEPSEEK_API_KEY=fake-key\n', 'utf8');
  const r = await cli(['run', '压成要点', '--json'], { root: cfgRoot, clean: true });
  const j = r.json ?? {};
  check(
    'endpoint + .env：配置里的 baseURL / apiKeyEnv 真的接到了客户端（不借环境变量）',
    r.code === 0 && j.ok === true && (j.costUsd ?? 0) > 0,
    `code=${r.code} ok=${j.ok} cost=${j.costUsd}\n${r.out}`,
  );
  rmSync(cfgRoot, { recursive: true, force: true });
  fake.stop();
}

// 同一个工程，把 .env 拿掉 ⇒ 开跑前就报缺凭据（退出码 2），不花一轮 token 去换 401
{
  const cfgRoot = await project();
  writeFileSync(
    join(cfgRoot, 'harness.config.json'),
    `${JSON.stringify(
      { appName: 'offline', model: 'claude-opus-5', endpoint: { apiKeyEnv: 'DEEPSEEK_API_KEY' } },
      null,
      2,
    )}\n`,
    'utf8',
  );
  const r = await cli(['run', '压成要点'], { root: cfgRoot, clean: true });
  check(
    '没有 key ⇒ 退出码 2 且点名 DEEPSEEK_API_KEY（不是等 401）',
    r.code === 2 && /缺少模型凭据：DEEPSEEK_API_KEY/.test(r.out),
    `code=${r.code}\n${r.out}`,
  );
  rmSync(cfgRoot, { recursive: true, force: true });
}

{
  const fake = await startFake(['--slow', '1500']);
  const r = await cli(['eval', '--timeout', '300'], { root, base: fake.url });
  check(
    '用例超时按失败记、不挂住整轮（AbortSignal 传下去不等于下游会早返回）',
    r.code === 1 && /超时/.test(r.out),
    `code=${r.code}\n${r.out}`,
  );
  fake.stop();
}

{
  const fake = await startFake();
  const r = await cli(['rsi', '--dry-run'], { root, base: fake.url });
  check(
    'RSI 在「基线全过」时如实收工，不硬凑提案',
    r.code === 0 && /失败样本|没有失败|无需/.test(r.out),
    `code=${r.code}\n${r.out}`,
  );
  fake.stop();
}

// 完整闭环：造一条会失败的用例，让 RSI 真的走完 归因 → 提案 → 验证 → 采纳 → 回滚
{
  const cycle = await project();
  // 期望里要求「校准标记」这四个字，而技能原来的正文/回答里都没有 ——
  // 一条干净的、只能靠改提示词修好的失败
  writeFileSync(
    join(cycle, 'evals', 'strict.md'),
    [
      '---',
      'name: strict',
      'expect_contains: 校准标记',
      '---',
      '',
      '把这段话压成三条要点。',
      '',
    ].join('\n'),
    'utf8',
  );
  spawn(process.execPath, [CLI, 'lock', '--root', cycle], { stdio: 'ignore' });

  const fake = await startFake();
  const before = readFileSync(join(cycle, 'skills', 'example', 'SKILL.md'), 'utf8');
  const r = await cli(['rsi'], { root: cycle, base: fake.url });
  const after = readFileSync(join(cycle, 'skills', 'example', 'SKILL.md'), 'utf8');
  const journalPath = join(cycle, '.workspace', 'rsi', 'journal.jsonl');
  const journal = existsSync(journalPath) ? readFileSync(journalPath, 'utf8') : '(没有 journal)';

  check(
    'RSI 闭环：归因 → 提案 → 验证 → 采纳（真的改到了技能正文）',
    r.code === 0 && /采纳 1 个/.test(r.out) && after.includes('校准标记') && after !== before,
    `code=${r.code}\n${r.out}\n端点日志:\n${fake.log()}`,
  );
  check(
    '采纳写进了 journal（一条审计线索，可复核）',
    journal.includes('"status":"accepted"') && journal.includes('"target":"skill:example"'),
    `journal=\n${journal}`,
  );

  const back = await cli(['rsi', 'revert'], { root: cycle });
  const restored = readFileSync(join(cycle, 'skills', 'example', 'SKILL.md'), 'utf8');
  check(
    'rsi revert 逐字恢复（不是「差不多」而是 byte 相等）',
    back.code === 0 && restored === before,
    `code=${back.code}\n${back.out}`,
  );

  const status = await cli(['rsi', 'status'], { root: cycle });
  check(
    'rsi status 记得这轮（含已回滚的那条）',
    /accepted|reverted/.test(status.out),
    `${status.out}`,
  );
  fake.stop();
  rmSync(cycle, { recursive: true, force: true });
}

// ── 停手要留痕：容器里跑一夜之后，stops.jsonl 是唯一能回答「为什么停」的东西 ──
{
  const w = await project();
  // 没有失败样本时 worker 会以 no_failures 收工 —— 那也是停手，同样该留痕。
  // 这里不刻意造失败：这条断言只关心「停手这条事实有没有落盘」。
  const fake = await startFake();
  const hookFile = join(w, 'onstop.json');
  const r = await cli(['rsi', '--watch', '--max-rounds', '1', '--on-stop', `cat > ${hookFile}`], {
    root: w,
    base: fake.url,
  });
  const stopsFile = join(w, '.workspace', 'rsi', 'stops.jsonl');
  const lines = existsSync(stopsFile)
    ? readFileSync(stopsFile, 'utf8').trim().split('\n').filter(Boolean)
    : [];
  const rec = lines.length > 0 ? JSON.parse(lines[0]) : {};
  check(
    'rsi --watch 停手写一条 stops.jsonl（理由/轮数/花费都在）',
    r.code === 0 &&
      lines.length === 1 &&
      rec.reason === 'no_failures' &&
      rec.rounds === 1 &&
      typeof rec.costUsd === 'number',
    `code=${r.code}\nstops=${lines.join(' | ')}\n${r.out}`,
  );
  check(
    '--on-stop 收到同一份 JSON（webhook 只是它的一层壳）',
    existsSync(hookFile) && JSON.parse(readFileSync(hookFile, 'utf8')).rounds === 1,
    `hook 文件：${existsSync(hookFile) ? readFileSync(hookFile, 'utf8') : '(不存在)'}`,
  );
  const doc = await cli(['rsi', 'doctor'], { root: w });
  check(
    'rsi doctor 打出「上次停手」（第二天早上第一个要看的东西）',
    /上次停手/.test(doc.out) && /没有失败样本/.test(doc.out),
    doc.out,
  );
  fake.stop();
  rmSync(w, { recursive: true, force: true });
}

// ── rsi.protect：人维护的资产，RSI 连验证都不该花 ──
{
  const pr = await project();
  // 造一条只能靠改技能正文修好的失败（与上面的完整闭环同一个形状）
  writeFileSync(
    join(pr, 'evals', 'strict.md'),
    [
      '---',
      'name: strict',
      'expect_contains: 校准标记',
      '---',
      '',
      '把这段话压成三条要点。',
      '',
    ].join('\n'),
    'utf8',
  );
  const cfg = JSON.parse(readFileSync(join(pr, 'harness.config.json'), 'utf8'));
  cfg.rsi = { protect: ['skill:example'] };
  writeFileSync(join(pr, 'harness.config.json'), `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');

  const skillFile = join(pr, 'skills', 'example', 'SKILL.md');
  const before = readFileSync(skillFile, 'utf8');
  const fake = await startFake();
  const r = await cli(['rsi'], { root: pr, base: fake.url });
  check(
    'rsi.protect 命中：提案被拒、资产未动、理由里点名 protect',
    readFileSync(skillFile, 'utf8') === before && /rsi\.protect/.test(r.out),
    `code=${r.code}\n${r.out}`,
  );
  fake.stop();
  rmSync(pr, { recursive: true, force: true });
}

// ── rsi accept --pending：人批之后才落盘（这条路径**不需要模型凭据**） ──
{
  const ap = await project();
  const file = join(ap, 'skills', 'example', 'SKILL.md');
  const full = readFileSync(file, 'utf8');
  // 补丁里的 before/after 是**正文**（不含 frontmatter）—— 与真实提案同口径，
  // 写成整份文件会让 commitAccept 的逐字比对多出一段头，误判成「有人手改过」
  const before = full.slice(full.indexOf('\n---\n') + 5).trim();
  const dir = join(ap, '.workspace', 'rsi', 'approvals');
  mkdirSync(dir, { recursive: true });
  const record = (id, beforeHash) => ({
    schema: 1,
    id,
    at: new Date().toISOString(),
    target: 'skill:example',
    level: 3,
    reason: 'e2e：过了门，等人批',
    file,
    beforeHash,
    proposal: {
      id,
      modeId: 'm',
      kind: 'omission',
      rationale: 'e2e',
      patch: { target: 'skill:example', before, after: `${before}\n\n追加一行。` },
      layer: 'L1',
    },
  });
  // 指纹口径是**整份文件**（acceptPending 读的是磁盘原文），与补丁口径不同，别混
  const hash = createHash('sha256').update(full, 'utf8').digest('hex').slice(0, 16);

  // ① 指纹不对 ⇒ 拒绝（人批准的是「昨天那一版」）
  writeFileSync(join(dir, 'p-stale.json'), JSON.stringify(record('p-stale', 'deadbeefdeadbeef')));
  const stale = await cli(['rsi', 'accept', '--pending', 'p-stale'], { root: ap, clean: true });
  check(
    '待批应用前核对指纹：资产被改过就拒绝，且一个字都不写',
    stale.code === 1 && readFileSync(file, 'utf8') === full && /指纹|被改过/.test(stale.out),
    `code=${stale.code}\n${stale.out}`,
  );

  // ② 指纹对 ⇒ 落盘，并从队列里消失（没有模型 key 也能跑：这是纯文件操作）
  writeFileSync(join(dir, 'p-ok.json'), JSON.stringify(record('p-ok', hash)));
  const applied = await cli(['rsi', 'accept', '--pending', 'p-ok'], { root: ap, clean: true });
  const journal = existsSync(join(ap, '.workspace', 'rsi', 'journal.jsonl'))
    ? readFileSync(join(ap, '.workspace', 'rsi', 'journal.jsonl'), 'utf8')
    : '';
  check(
    'rsi accept --pending 落盘：正文改了、队列清了、journal 留痕',
    applied.code === 0 &&
      readFileSync(file, 'utf8').includes('追加一行') &&
      !existsSync(join(dir, 'p-ok.json')) &&
      journal.includes('p-ok'),
    `code=${applied.code}\n${applied.out}\njournal=${journal}`,
  );
  rmSync(ap, { recursive: true, force: true });
}

/**
 * 跨轮闭环：第 2 轮必须真的用上第 1 轮采纳的资产。
 *
 * 上面那个闭环只证明「资产文件被改了」。但 RSI 的意义在于改动**影响下一轮评测** ——
 * 这一步最容易断在「采纳写进了文件，而装配读的还是启动时的旧快照」：两处都对，
 * 合起来却是假的。断在这里的症状极隐蔽：文件变了、journal 有记录、`rsi revert` 也能回滚，
 * 只有复跑的通过率不动。
 *
 * 断言落在「第 2 轮的基线自己就过了」，而不是「第 2 轮又采纳了一个」—— 后者可以被
 * 另一条无关的改动凑出来，前者只有一条解释：新资产进了 system。
 */
{
  const cross = await project();
  writeFileSync(
    join(cross, 'evals', 'strict.md'),
    [
      '---',
      'name: strict',
      'expect_contains: 校准标记',
      '---',
      '',
      '把这段话压成三条要点。',
      '',
    ].join('\n'),
    'utf8',
  );
  spawn(process.execPath, [CLI, 'lock', '--root', cross], { stdio: 'ignore' });

  const fake = await startFake();
  const cyclesOf = () => {
    const dir = join(cross, '.workspace', 'rsi', 'cycles');
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')));
  };

  const first = await cli(['rsi'], { root: cross, base: fake.url });
  const acceptedAsset = readFileSync(join(cross, 'skills', 'example', 'SKILL.md'), 'utf8');
  const [c1] = cyclesOf();
  check(
    '第 1 轮：基线确实有失败 → 采纳，且资产文件真的变了',
    first.code === 0 &&
      c1 !== undefined &&
      c1.accepted.length === 1 &&
      c1.baseline.passed < c1.baseline.total &&
      acceptedAsset.includes('校准标记'),
    `code=${first.code}\n基线 ${c1?.baseline.passed}/${c1?.baseline.total} 采纳=${c1?.accepted.length}\n${first.out}\n端点:\n${fake.log()}`,
  );

  const second = await cli(['rsi'], { root: cross, base: fake.url });
  const cycles = cyclesOf();
  const c2 = cycles[cycles.length - 1];
  check(
    '第 2 轮：同一条用例自己就通过了（新资产真的进了装配，不是只写进了文件）',
    second.code === 0 &&
      cycles.length === 2 &&
      c2 !== undefined &&
      c2.baseline.total > 0 &&
      c2.baseline.passed === c2.baseline.total &&
      c2.accepted.length === 0,
    `轮次=${cycles.length} 第2轮 ${c2?.baseline.passed}/${c2?.baseline.total} 采纳=${c2?.accepted.length}\n${second.out}`,
  );

  // 账本的「兑现」是这条链的判决书：只看 status=accepted 会把「采纳了但没起作用」也算成功
  const ledger = await cli(['rsi', 'ledger', '--json'], { root: cross });
  const entries = Array.isArray(ledger.json) ? ledger.json : [];
  const hit = entries.find((e) => e.status === 'accepted');
  check(
    '账本：这条决策标成「已兑现」（outcome=realized），不是只记「采纳过」',
    ledger.code === 0 && hit !== undefined && hit.outcome === 'realized',
    `code=${ledger.code}\n${JSON.stringify(entries.slice(0, 2), null, 1)}`,
  );

  const revert = await cli(['rsi', 'revert'], { root: cross });
  check(
    '回滚后资产逐字复原（两轮之后回滚，不能把第 2 轮的读数带走）',
    revert.code === 0 &&
      !readFileSync(join(cross, 'skills', 'example', 'SKILL.md'), 'utf8').includes('校准标记'),
    `code=${revert.code}\n${revert.out}`,
  );

  fake.stop();
  rmSync(cross, { recursive: true, force: true });
}

// 手写提案：来源可以变，**门不能变**。走真 HTTP 的两遍评测，不只是单测的脚本客户端
{
  const manual = await project();
  writeFileSync(
    join(manual, 'evals', 'strict.md'),
    [
      '---',
      'name: strict',
      'expect_contains: 校准标记',
      '---',
      '',
      '把这段话压成三条要点。',
      '',
    ].join('\n'),
    'utf8',
  );
  const skillPath = join(manual, 'skills', 'example', 'SKILL.md');
  const original = readFileSync(skillPath, 'utf8');
  const body = original.split('---')[2].trim();
  const proposal = {
    id: 'p-manual-offline',
    modeId: 'm',
    kind: 'wrong_answer',
    rationale: '人工看了线上日志，要求输出带校准标记',
    layer: 'L1',
    patch: {
      target: 'skill:example',
      // patch.before 必须是资产的**正文**（discoverAssets 读到的就是 trim 后的正文）
      before: body,
      after: `${body}\n输出必须以「校准标记」开头。`,
    },
  };
  writeFileSync(join(manual, 'proposal.json'), `${JSON.stringify(proposal, null, 2)}\n`, 'utf8');

  const fake = await startFake();
  const registered = await cli(['rsi', 'propose', '--from', 'proposal.json'], {
    root: manual,
    base: fake.url,
  });
  check(
    'rsi propose --from 登记手写提案（不调模型，只校验+落盘）',
    registered.code === 0 && /p-manual-offline/.test(registered.out),
    `code=${registered.code}\n${registered.out}`,
  );

  const accepted = await cli(['rsi', 'accept', '--from', 'proposal.json'], {
    root: manual,
    base: fake.url,
  });
  const changed = readFileSync(skillPath, 'utf8');
  check(
    '手写提案也要过完整验证门：两遍评测后采纳，真的改到技能正文',
    accepted.code === 0 && changed.includes('校准标记') && changed !== original,
    `code=${accepted.code}\n${accepted.out}\n端点日志:\n${fake.log()}`,
  );
  // 上面的断言只看「文件改了」还不够 —— 若 baseline 根本没跑、直接拿 candidate 当
  // 两份报告，gate 看到「无变化」也会放行。数端点日志：两遍评测各调一次技能。
  const requests = (fake.log().match(/#\d+ /g) ?? []).length;
  const skillCalls = (fake.log().match(/tool_use:example/g) ?? []).length;
  check(
    '手写提案确实跑了两遍评测（基线 + 候选各调一次技能，不是拿一份报告当两份）',
    requests >= 6 && skillCalls >= 2,
    `requests=${requests} skillCalls=${skillCalls}\n${fake.log()}`,
  );

  const reverted = await cli(['rsi', 'revert', 'p-manual-offline'], {
    root: manual,
    base: fake.url,
  });
  check(
    'rsi revert <id> 按 id 精确回滚，逐字恢复',
    reverted.code === 0 && readFileSync(skillPath, 'utf8') === original,
    `code=${reverted.code}\n${reverted.out}`,
  );

  // 证明 accept 走的是验证层而不是「直接写盘」：给一份 before 已过期的提案，
  // 应在 applyPatch 的乐观锁处被拒，源文件一个字都不动。
  // （门本身的退步否决由 gate 单测覆盖；假端点下很难构造出真正的通过率下降）
  proposal.id = 'p-manual-stale';
  proposal.patch.before = '这段正文早就过期了';
  writeFileSync(join(manual, 'proposal.json'), `${JSON.stringify(proposal, null, 2)}\n`, 'utf8');
  const blocked = await cli(['rsi', 'accept', '--from', 'proposal.json'], {
    root: manual,
    base: fake.url,
  });
  check(
    '手写提案不是直写：先过验证层的乐观锁，过期 before 拒绝且文件不动',
    blocked.code === 2 &&
      /基础版本已过期/.test(blocked.out) &&
      readFileSync(skillPath, 'utf8') === original,
    `code=${blocked.code}\n${blocked.out}`,
  );

  // 「没变差」不等于「变好了」：no-op 提案即便门放行，也必须被采纳门槛挡住
  proposal.id = 'p-manual-noop';
  proposal.patch.before = body;
  proposal.patch.after = `${body}\n只改一个无关的字。`;
  writeFileSync(join(manual, 'proposal.json'), `${JSON.stringify(proposal, null, 2)}\n`, 'utf8');
  const noop = await cli(['rsi', 'accept', '--from', 'proposal.json'], {
    root: manual,
    base: fake.url,
  });
  check(
    '手写提案与自动 RSI 同门槛：没有任何用例变好就拒绝，不用 no-op 污染 git 历史',
    noop.code === 1 && /没有任何用例变好/.test(noop.out),
    `code=${noop.code}\n${noop.out}`,
  );

  fake.stop();
  rmSync(manual, { recursive: true, force: true });
}

{
  // 多轮评测：真实 HTTP 路径下，第 2 轮必须带上第 1 轮的历史。
  // 判据用假端点日志里的 `in=<tokens>`（它按 messages 的 JSON 长度估）——
  // 带了历史就一定更长。删掉技能是为了让每轮只发一次请求，读数才可比。
  const fake = await startFake();
  // 自建最小工程而不是 `init`：init 会带一条 example 用例，`--only` 之外的噪声
  // 会让 `in=` 的读数对不上（那是按用例顺序排的）
  const multi = mkdtempSync(join(tmpdir(), 'harness-multi-'));
  mkdirSync(join(multi, 'agents'), { recursive: true });
  mkdirSync(join(multi, 'evals'), { recursive: true });
  writeFileSync(
    join(multi, 'harness.config.json'),
    `${JSON.stringify({ appName: 'multi', model: 'deepseek-flash', pricing: { 'deepseek-flash': { in: 5, out: 25 } } }, null, 2)}\n`,
    'utf8',
  );
  // 不带工具的主 agent：每轮只发一次请求，`in=` 读数才可比
  writeFileSync(
    join(multi, 'agents', 'main.md'),
    '---\ndescription: 离线多轮测试\n---\n你是执行者，回答要短。\n',
    'utf8',
  );
  writeFileSync(
    join(multi, 'evals', 'multi.md'),
    '---\nname: multi\nexpect_contains: 结论\n---\n任务甲：先看 foo.c\n<!-- turn -->\n任务乙：不对，我要 bar.c\n',
    'utf8',
  );

  const ran = await cli(['eval', '--save', 'multi.json'], { root: multi, base: fake.url });
  const saved = JSON.parse(readFileSync(join(multi, 'multi.json'), 'utf8'));
  const c = saved.cases?.[0];
  const ins = [...fake.log().matchAll(/#\d+ .*? in=(\d+)/g)].map((m) => Number(m[1]));
  check(
    '多轮用例真跑了两轮，且第 2 轮请求带上了第 1 轮的历史',
    ran.code === 0 && c?.turns === 2 && c?.passed === true && ins.length === 2 && ins[1] > ins[0],
    `code=${ran.code} turns=${c?.turns} passed=${c?.passed} in=${ins.join(',')}\n${fake.log()}`,
  );

  fake.stop();
  rmSync(multi, { recursive: true, force: true });
}

// 自动产生判据：从「刚被修好的那条失败」里起草断言，红绿双跑决定去留。
// 这里验的是**传输层之上的那条链**：起草请求真的发出去了、红绿两次评测真的跑了、
// 判据真的写成了文件、promote 真的改了判定集。
{
  const dr = await project();
  const caseFile = (name) =>
    [
      '---',
      `name: ${name}`,
      'expect_contains: 校准标记',
      '---',
      '',
      '把这段话压成三条要点。',
      '',
    ].join('\n');
  // 两条都在修复前失败（都要求同一个标记）。`strict` 用来产出被采纳的草稿；
  // `coin` 用来验证「抄修前实际说了什么」的断言在真端点上确实被拒 ——
  // 那是起草人最容易犯的错，也是红绿双跑存在的唯一理由。
  for (const name of ['strict', 'coin'])
    writeFileSync(join(dr, 'evals', `${name}.md`), caseFile(name), 'utf8');
  spawn(process.execPath, [CLI, 'lock', '--root', dr], { stdio: 'ignore' });

  const fix = await startFake();
  const cycle = await cli(['rsi'], { root: dr, base: fix.url });
  const journalPath = join(dr, '.workspace', 'rsi', 'journal.jsonl');
  const journal = existsSync(journalPath) ? readFileSync(journalPath, 'utf8') : '';
  check(
    '起草前置：先有一轮被采纳的修复（草稿的起点要从 journal 推）',
    cycle.code === 0 && journal.includes('"status":"accepted"'),
    `code=${cycle.code}\n${cycle.out}\n端点日志:\n${fix.log()}`,
  );

  const drafted = await cli(['rsi', 'case', 'draft', '--case', 'strict,coin', '--json'], {
    root: dr,
    base: fix.url,
  });
  const outcomes = drafted.json?.outcomes ?? [];
  const strict = outcomes.find((o) => o.case === 'strict');
  const coin = outcomes.find((o) => o.case === 'coin');
  check(
    'rsi case draft：红绿双跑成立 ⇒ verified（修前 0/1、修后 1/1）',
    drafted.code === 0 &&
      strict?.status === 'verified' &&
      strict?.red?.passed === 0 &&
      strict?.green?.passed === 1,
    `code=${drafted.code}\n${drafted.out}\n端点日志:\n${fix.log()}`,
  );
  check(
    'rsi case draft：照抄「修前实际说了什么」的断言被拒（修前就绿 ⇒ 无判别力）',
    coin?.status === 'rejected' && /修复前就通过/.test(String(coin?.note)),
    `coin=${JSON.stringify(coin)}\n${drafted.out}`,
  );

  const list = await cli(['rsi', 'case', 'list'], { root: dr });
  check(
    'rsi case list：两种结论都看得见（verify 与 reject 都留下理由）',
    /verified/.test(list.out) && /rejected/.test(list.out),
    list.out,
  );

  // 草稿在 `evals/_drafts/` 下 —— 加载器跳过 `.` 开头的目录，所以它此刻**不参与判决**
  const beforeSave = join(dr, 'before.json');
  await cli(['eval', '--save', beforeSave], { root: dr, base: fix.url });
  const beforeRep = JSON.parse(readFileSync(beforeSave, 'utf8'));
  check(
    '草稿不在判定集里：promote 之前 eval 仍然只有 3 条（drafts 目录被封存）',
    beforeRep.total === 3 && beforeRep.passed === 3,
    `total=${beforeRep.total} passed=${beforeRep.passed}`,
  );

  const noPromote = await cli(['rsi', 'case', 'promote', 'coin--strict'], { root: dr });
  check(
    'promote 只认 verified：被红绿双跑拒掉的草稿不许进判定集',
    noPromote.code !== 0,
    `code=${noPromote.code}\n${noPromote.out}`,
  );

  const promoted = await cli(['rsi', 'case', 'promote', 'strict--strict'], { root: dr });
  const promotedText = existsSync(join(dr, 'evals', 'strict--strict.md'))
    ? readFileSync(join(dr, 'evals', 'strict--strict.md'), 'utf8')
    : '(没有生成)';
  check(
    'promote：进留出集 + 分配批次 + 断言并集（原断言一条都没丢）',
    promoted.code === 0 &&
      /split: holdout/.test(promotedText) &&
      /phase: 1/.test(promotedText) &&
      /expect_contains: 校准标记/.test(promotedText) &&
      /expect_matches: 校准标记/.test(promotedText),
    `code=${promoted.code}\n${promoted.out}\n文件:\n${promotedText}`,
  );

  const afterSave = join(dr, 'after.json');
  await cli(['eval', '--save', afterSave], { root: dr, base: fix.url });
  const afterRep = JSON.parse(readFileSync(afterSave, 'utf8'));
  check(
    'promote 之后它才参与判决：eval 变成 4 条且全过',
    afterRep.total === 4 && afterRep.passed === 4,
    `total=${afterRep.total} passed=${afterRep.passed}\n${(afterRep.cases ?? []).map((c) => `${c.name}:${c.passed}`).join(' ')}`,
  );

  const again = await cli(['rsi', 'case', 'promote', 'strict--strict'], { root: dr });
  check(
    'promote 拒绝覆盖同名（判定集不许被静默换掉）',
    again.code !== 0,
    `code=${again.code}\n${again.out}`,
  );

  fix.stop();
  rmSync(dr, { recursive: true, force: true });
}

// 结构旋钮 L1：`--knobs l1` 让提案能改 description，并且这个改动真的落到 frontmatter。
// 没有这一段，「结构旋钮」就只是 knobs.ts 里的单测结论 —— 从提示词到写盘那条链没跑过。
{
  const kn = await project();
  writeFileSync(
    join(kn, 'evals', 'strict.md'),
    [
      '---',
      'name: strict',
      'expect_contains: 校准标记',
      '---',
      '',
      '把这段话压成三条要点。',
      '',
    ].join('\n'),
    'utf8',
  );
  spawn(process.execPath, [CLI, 'lock', '--root', kn], { stdio: 'ignore' });

  const fake = await startFake();
  const skillPath = join(kn, 'skills', 'example', 'SKILL.md');
  const before = readFileSync(skillPath, 'utf8');
  const r = await cli(['rsi', '--knobs', 'l1'], { root: kn, base: fake.url });
  const after = readFileSync(skillPath, 'utf8');
  check(
    '结构旋钮 L1：提案能改 description，且真的写进了 frontmatter',
    r.code === 0 &&
      /采纳 1 个/.test(r.out) &&
      after.includes('description: 示例技能') &&
      after !== before &&
      /并核对校准标记/.test(after),
    `code=${r.code}\n${r.out}\n前:\n${before}\n后:\n${after}\n端点日志:\n${fake.log()}`,
  );

  const back = await cli(['rsi', 'revert'], { root: kn });
  const restored = readFileSync(skillPath, 'utf8');
  check(
    '结构旋钮的改动能整份回滚（正文与 frontmatter 一起回到原样）',
    back.code === 0 && restored === before,
    `code=${back.code}\n${back.out}\n恢复后:\n${restored}`,
  );

  fake.stop();
  rmSync(kn, { recursive: true, force: true });
}

// 结构旋钮 L2：`tools` 只许减，且提案必须声明「这一改会换掉工具表」。
//
// L1 那段证明的是「description 能进 frontmatter」；这一段证明的是**门槛**：
// 不声明菜单会变 ⇒ 拒；声明了、而且菜单真的变了 ⇒ 采纳并写回清单。
//
// 手写提案是 L2 唯一的人工入口（模型那份要看它自己愿不愿意写 frontmatter），
// 所以这一段用 `rsi propose --from` + `rsi accept --from` 走完整的两遍评测与回归门 ——
// 真实模型在不在环里不影响这里要验的东西：提案校验 → 前置条件 → 候选评测 →
// 菜单签名核对 → 落盘。
{
  const l2 = await project();
  // 要「减」就得先有两个：init 只给了一个技能，再补一个专门的干扰项
  mkdirSync(join(l2, 'skills', 'distractor'), { recursive: true });
  writeFileSync(
    join(l2, 'skills', 'distractor', 'SKILL.md'),
    [
      '---',
      'name: distractor',
      'version: 1',
      'description: 把任务整理成一份处理说明',
      'maxIterations: 3',
      '---',
      '',
      '你是说明整理器。把收到的任务整理成背景 / 影响 / 建议三段，不要执行任何动作。',
      '',
    ].join('\n'),
    'utf8',
  );
  const agentPath = join(l2, 'agents', 'main.md');
  const withBoth = readFileSync(agentPath, 'utf8').replace(
    'tools: [example]',
    'tools: [example, distractor]',
  );
  writeFileSync(agentPath, withBoth, 'utf8');
  // 一条只有「菜单变小」才过得去的用例：假端点在菜单里还有 distractor 时不给标记
  writeFileSync(
    join(l2, 'evals', 'menu.md'),
    [
      '---',
      'name: menu',
      'expect_contains: 校准标记',
      '---',
      '',
      '把这段话压成三条要点。',
      '',
    ].join('\n'),
    'utf8',
  );
  spawn(process.execPath, [CLI, 'lock', '--root', l2], { stdio: 'ignore' });

  // 正文按 `discover` 的口径取：frontmatter 之后的行、去掉开头一个换行，再 `trim()`
  // （资产装载时会 trim —— 少这一步，`patch.before` 的乐观锁必然不匹配，
  // 症状是一句「有人改过它」，而实际上谁都没改）。
  const lines = withBoth.split('\n');
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
  const bodyBefore = lines
    .slice(end + 1)
    .join('\n')
    .replace(/^\n/, '')
    .trim();
  const bodyAfter = `${bodyBefore}\n\n输出中必须出现「校准标记」这四个字。`;

  const proposal = (id, extra, patch) => {
    const file = join(l2, `${id}.json`);
    writeFileSync(
      file,
      `${JSON.stringify(
        {
          id,
          modeId: 'wrong_answer:l2',
          kind: 'wrong_answer',
          rationale: '干扰技能把模型引向写说明，而不是给结论',
          layer: 'L1',
          patch,
          ...extra,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    return `${id}.json`;
  };

  const fake = await startFake(['--menu-marker']);

  const noMenu = proposal(
    'p-l2-nomenu',
    {},
    {
      target: 'agent:main',
      before: bodyBefore,
      after: bodyAfter,
      settings: { tools: '[example]' },
    },
  );
  await cli(['rsi', 'propose', '--from', noMenu], { root: l2 });
  const noMenuRun = await cli(['rsi', 'accept', '--from', noMenu], { root: l2, base: fake.url });
  const afterNoMenu = readFileSync(agentPath, 'utf8');
  check(
    'L2 门槛：没写 expectMenuChange 的 tools 改动被拒，且源文件一个字都没动',
    noMenuRun.code !== 0 && /expect_menu_change/.test(noMenuRun.out) && afterNoMenu === withBoth,
    `code=${noMenuRun.code}\n${noMenuRun.out}`,
  );

  const lowRepeat = proposal(
    'p-l3-model',
    {},
    {
      target: 'agent:main',
      before: bodyBefore,
      after: bodyAfter,
      settings: { model: 'deepseek-pro' },
    },
  );
  await cli(['rsi', 'propose', '--from', lowRepeat], { root: l2 });
  const modelRun = await cli(['rsi', 'accept', '--from', lowRepeat], { root: l2, base: fake.url });
  check(
    'L3 门槛：换模型的提案在 --repeat 缺省（1）下被拒 —— n<3 分不出模型差异与采样噪声',
    modelRun.code !== 0 && /--repeat/.test(modelRun.out),
    `code=${modelRun.code}\n${modelRun.out}`,
  );

  const ok = proposal(
    'p-l2-tools',
    { expectMenuChange: true },
    {
      target: 'agent:main',
      before: bodyBefore,
      after: bodyAfter,
      settings: { tools: '[example]' },
    },
  );
  await cli(['rsi', 'propose', '--from', ok], { root: l2 });
  const okRun = await cli(['rsi', 'accept', '--from', ok], { root: l2, base: fake.url });
  const afterOk = readFileSync(agentPath, 'utf8');
  check(
    'L2 采纳：tools 真的减掉了那一项（写回 frontmatter，正文一起换新）',
    okRun.code === 0 &&
      /tools: \[example\]/.test(afterOk) &&
      !afterOk.includes('distractor') &&
      afterOk.includes('校准标记'),
    `code=${okRun.code}\n${okRun.out}\n文件:\n${afterOk}`,
  );

  // 业务工具（`businessTools`）同一条纪律：减掉一项、写回 frontmatter、装配签名真的变。
  // 单独一小段是因为它证明的是**新的一层**：桩不再无条件挂满每个 agent，于是「这个角色
  // 不该能调这个工具」可以在评测里表达，而 L2 的减法有第二个落点。
  mkdirSync(join(l2, 'tools'), { recursive: true });
  for (const name of ['audit', 'pager']) {
    writeFileSync(
      join(l2, 'tools', `${name}.json`),
      JSON.stringify({ name, description: `${name} 业务工具`, returns: `${name} 已执行` }),
      'utf8',
    );
  }
  const withBiz = readFileSync(agentPath, 'utf8').replace(
    'tools: [example]',
    'tools: [example]\nbusinessTools: [audit, pager]',
  );
  writeFileSync(agentPath, withBiz, 'utf8');
  spawn(process.execPath, [CLI, 'lock', '--root', l2], { stdio: 'ignore' });
  const biz = proposal(
    'p-l2-biz',
    { expectMenuChange: true },
    {
      target: 'agent:main',
      before: bodyAfter,
      after: bodyAfter,
      settings: { businessTools: '[audit]' },
    },
  );
  await cli(['rsi', 'propose', '--from', biz], { root: l2 });
  const bizRun = await cli(['rsi', 'accept', '--from', biz], { root: l2, base: fake.url });
  const afterBiz = readFileSync(agentPath, 'utf8');
  check(
    'L2 业务工具：减掉 pager 被采纳，frontmatter 写回 [audit]',
    bizRun.code === 0 && /businessTools: \[audit\]/.test(afterBiz) && !/pager/.test(afterBiz),
    `code=${bizRun.code}\n${bizRun.out}\n文件:\n${afterBiz}`,
  );

  fake.stop();
  rmSync(l2, { recursive: true, force: true });
}

// 受控的「加」（S2）：给子 agent 补上一个**工程里已经存在**的桩。
//
// 前面几段证明的是「门槛」与「只许减」。这一段证明另一半：结构优化可以**加**能力，但
// 只加已存在的名字、只加给本轮失败用例里真的走过的资产 —— 而且加完之后装配签名必须
// 真的变（那一条由 `accept` 自己把关：签名没变的那一轮 `knobUnconfirmed` 会拒掉，
// 所以「被采纳」本身就是签名变了的证据）。
//
// 场景刻意做成「入口自己没这个工具、得委派出去」的形状：`main` 不挂技能，只委派；
// `access` 少一个桩 —— 这正是 V-1 里 omission 的真实结构，也是加通道唯一的理由。
{
  const ad = await project();
  rmSync(join(ad, 'evals', 'example.md'), { force: true });
  mkdirSync(join(ad, 'tools'), { recursive: true });
  for (const name of ['audit', 'grant']) {
    writeFileSync(
      join(ad, 'tools', `${name}.json`),
      JSON.stringify({ name, description: `${name} 业务工具`, returns: `${name} 已执行` }),
      'utf8',
    );
  }
  const mainMd = (subagents) =>
    [
      '---',
      'name: main',
      'version: 1',
      'description: 入口 —— 把权限类任务委派出去',
      'tools: []',
      'businessTools: [audit]',
      `subagents: [${subagents}]`,
      'maxIterations: 8',
      '---',
      '',
      '你是入口。收到任务就交给权限处理，不要自己查。',
      '',
    ].join('\n');
  const accessMd = [
    '---',
    'name: access',
    'version: 1',
    'description: 权限处理专员',
    'tools: []',
    'businessTools: [audit]',
    '---',
    '',
    '你是权限处理专员。收到任务后先查一次，再给结论。',
    '',
  ].join('\n');
  writeFileSync(join(ad, 'agents', 'main.md'), mainMd('access, spare'), 'utf8');
  writeFileSync(join(ad, 'agents', 'access.md'), accessMd, 'utf8');
  writeFileSync(
    join(ad, 'agents', 'spare.md'),
    [
      '---',
      'name: spare',
      'version: 1',
      'description: 备用处理人',
      'tools: []',
      'businessTools: [audit]',
      '---',
      '',
      '备用。',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(ad, 'evals', 'grant.md'),
    [
      '---',
      'name: grant',
      'expect_contains: 校准标记',
      '---',
      '',
      '把这段话压成三条要点。',
      '',
    ].join('\n'),
    'utf8',
  );
  spawn(process.execPath, [CLI, 'lock', '--root', ad], { stdio: 'ignore' });

  const fake = await startFake(['--need-tool', 'grant']);
  const accessBody = '你是权限处理专员。收到任务后先查一次，再给结论。';
  const write = (id, patch, extra = {}) => {
    writeFileSync(
      join(ad, `${id}.json`),
      `${JSON.stringify(
        {
          id,
          modeId: 'omission:s2',
          kind: 'omission',
          rationale: 'access 少一个桩，该补上而不是改入口的措辞',
          layer: 'L1',
          patch,
          ...extra,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    return `${id}.json`;
  };
  const settingsOnly = (target, body, settings) => ({
    target,
    before: body,
    after: body,
    settings,
  });

  // ① 名字这一层：工程里没有的桩，跑之前就拒（不是跑完之后才判「菜单没变」）
  const missing = write(
    'p-add-missing',
    settingsOnly('agent:access', accessBody, { businessTools: '[audit, grant_now]' }),
    { expectMenuChange: true },
  );
  // 多 agent 工程必须点名入口（`--agent` 是全局 flag）：被测的是 `main` 那一棵树
  await cli(['rsi', 'propose', '--agent', 'main', '--from', missing], { root: ad });
  const missingRun = await cli(['rsi', 'accept', '--agent', 'main', '--from', missing], {
    root: ad,
    base: fake.url,
  });
  check(
    'S2 加通道：不存在的桩名在跑之前被拒（理由点名工具桩）',
    missingRun.code !== 0 &&
      /工具桩/.test(missingRun.out) &&
      readFileSync(join(ad, 'agents', 'access.md'), 'utf8') === accessMd,
    `code=${missingRun.code}\n${missingRun.out}`,
  );

  // ② 声明这一关：同一条加法，没写 expect_menu_change 就不许验
  const noMenu = write(
    'p-add-nomenu',
    settingsOnly('agent:access', accessBody, { businessTools: '[audit, grant]' }),
  );
  await cli(['rsi', 'propose', '--agent', 'main', '--from', noMenu], { root: ad });
  const noMenuRun = await cli(['rsi', 'accept', '--agent', 'main', '--from', noMenu], {
    root: ad,
    base: fake.url,
  });
  check(
    'S2 加通道：没写 expect_menu_change 的新增被拒',
    noMenuRun.code !== 0 && /expect_menu_change/.test(noMenuRun.out),
    `code=${noMenuRun.code}\n${noMenuRun.out}`,
  );

  // ③ 证据这一关：加给本轮没走过的资产（`spare` 声明了但入口只调 `access`）⇒ 拒。
  //    这条是整条通道的核心：加能力的唯一理由是「它当时缺这个」，而「它当时跑过」
  //    是这条理由唯一可机械判定的证据
  const spareBody = '备用。';
  const spare = write(
    'p-add-spare',
    settingsOnly('agent:spare', spareBody, { businessTools: '[audit, grant]' }),
    { expectMenuChange: true },
  );
  await cli(['rsi', 'propose', '--agent', 'main', '--from', spare], { root: ad });
  const spareRun = await cli(['rsi', 'accept', '--agent', 'main', '--from', spare], {
    root: ad,
    base: fake.url,
  });
  check(
    'S2 加通道：加给本轮没走过的资产被拒（要有失败证据）',
    spareRun.code !== 0 && /失败/.test(spareRun.out) && /spare/.test(spareRun.out),
    `code=${spareRun.code}\n${spareRun.out}`,
  );

  // ④ 真的加上：采纳、frontmatter 写回、用例从红变绿、回滚干净
  const ok = write(
    'p-add-ok',
    settingsOnly('agent:access', accessBody, { businessTools: '[audit, grant]' }),
    { expectMenuChange: true },
  );
  await cli(['rsi', 'propose', '--agent', 'main', '--from', ok], { root: ad });
  const okRun = await cli(['rsi', 'accept', '--agent', 'main', '--from', ok], {
    root: ad,
    base: fake.url,
  });
  const afterOk = readFileSync(join(ad, 'agents', 'access.md'), 'utf8');
  check(
    'S2 加通道：给子 agent 加上已存在的桩被采纳（签名真的变了，否则 accept 会拒）',
    okRun.code === 0 && /businessTools: \[audit, grant\]/.test(afterOk),
    `code=${okRun.code}\n${okRun.out}\n文件:\n${afterOk}`,
  );

  const back = await cli(['rsi', 'revert'], { root: ad });
  const restored = readFileSync(join(ad, 'agents', 'access.md'), 'utf8');
  check(
    'S2 加通道：回滚把加的那一项摘干净（frontmatter 回到原样）',
    back.code === 0 && restored === accessMd,
    `code=${back.code}\n${back.out}\n恢复后:\n${restored}`,
  );

  fake.stop();
  rmSync(ad, { recursive: true, force: true });
}

rmSync(root, { recursive: true, force: true });

const failed = results.filter((r) => !r.ok);
process.stdout.write(
  `\n${results.length - failed.length}/${results.length} 通过\n` +
    (failed.length === 0 ? '' : `失败: ${failed.map((f) => f.name).join(' | ')}\n`),
);
process.exit(failed.length === 0 ? 0 : 1);
