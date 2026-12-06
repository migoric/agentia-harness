import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join as joinPath, relative as relativePath, resolve } from 'node:path';
import type { AssetSet } from '../../assets/types.js';
import { type HarnessConfig, reportsDir } from '../../config/index.js';
import { describeError, HarnessError } from '../../errors.js';
import type { JudgeSettings } from '../../evals/judge/judge-gate.js';
import { appendRun } from '../../evals/report/history.js';
import { assertCasesExist, runSuite, type SuiteTuning } from '../../evals/run/run.js';
import type { EvalReport } from '../../evals/types.js';
import { effectiveModel } from '../../run/assembly/app.js';
import type { CaseRunner } from '../../run/case-runner.js';
import { unpricedHint } from '../../run/probe/endpoint.js';
import { createRemoteRunner } from '../../run/remote/remote.js';
import { type CostNote, createRunner } from '../../run/runner.js';
import { boolFlag, csvFlag, numFlag, strFlag } from '../args.js';
import { assetsOf, type CliContext } from '../context.js';
import { authHint, formatError } from '../diagnose/run-diagnose.js';
import { json, say, warn } from '../render/output.js';
import { renderReport } from '../render/render.js';
import { requireModel } from '../require-model.js';

/**
 * `--judge [模型名]`：开判官。
 *
 * 只写 `--judge` 时用**被测对象同一个模型** —— 这是缺省里最省事、也最容易解释的一种。
 * 但要清楚它的代价：模型给自己打分会有自偏好（同一份输出，它更愿意判合格），
 * 所以想要一个能拿来当证据的读数，就该显式给它另一个模型。
 */
function judgeOf(ctx: CliContext, assets: AssetSet): JudgeSettings | undefined {
  const raw = ctx.flags.judge;
  if (raw === undefined) return undefined;
  const explicit = typeof raw === 'string' ? raw.trim() : undefined;
  if (explicit === '') {
    throw new HarnessError('config.invalid', '--judge 的模型名不能是空串（要缺省就别跟值）');
  }
  if (explicit !== undefined) return { model: explicit };
  const agent = assets.agents.find((a) => a.name === (ctx.agent ?? assets.agents[0]?.name));
  return {
    model:
      agent === undefined ? (ctx.config.model ?? 'unknown') : effectiveModel(ctx.config, agent),
  };
}

/** `harness run "<task>"` —— 跑一次，打印结果与 traceId */
export async function runCommand(ctx: CliContext, task: string): Promise<number> {
  if (task.trim() === '') {
    // 用法错，不是「跑了但没达标」：用 run.failed 会让 CI 把「漏了参数」读成「评测失败」
    throw new HarnessError('config.invalid', 'run 需要任务描述：harness run "..."');
  }
  requireModel(ctx);
  const runner = createRunner(ctx.config, assetsOf(ctx), ctx.agent);
  const out = await runner.run(task);
  if (boolFlag(ctx.flags, 'json')) {
    json({
      text: out.text,
      ok: out.ok,
      stopReason: out.stopReason,
      tokens: out.tokens,
      model: runner.model,
      costUsd: out.costUsd ?? null,
      costNote: out.costNote ?? null,
      iterations: out.iterations,
      durationMs: out.durationMs,
      skills: out.skills,
      subagents: out.subagents,
      traceId: out.trace.traceId,
      error: out.error ?? null,
    });
  } else {
    say(out.text);
    say(
      `\n[${out.stopReason}] ${out.tokens} token${costSuffix(out.costUsd)} · ${out.iterations} 轮 · ${out.durationMs}ms · trace ${out.trace.traceId}`,
    );
    // 失败原因必须打出来。`text` 在失败时通常是空的，状态行又只有一个 `stopReason`
    // 词 —— 两者合起来就是「一行没有任何信息的红字」。而 `error` 里其实有完整的
    // 上游报文（HTTP 状态、端点原话），它此前只走 `--json`，等于**只有写脚本的人看得见**。
    if (!out.ok && out.error !== undefined) {
      warn(`\n错误：${formatError(out.error)}`);
      const hint = authHint(out.error, ctx.config);
      if (hint !== undefined) warn(hint);
    }
    if (out.skills.length > 0) say(`技能：${out.skills.join(', ')}`);
    if (out.subagents.length > 0) say(`委派：${out.subagents.join(', ')}`);
    // 「没读数」必须说清是哪一种：一个是配置能修的，一个不是
    const why = costNoteHint(out.costNote, ctx.config, runner.model);
    if (why !== undefined) warn(why);
  }
  return out.ok ? 0 : 1;
}

/**
 * `costSuffix` 的反面：**没有**成本读数时解释原因。
 *
 * 静默不打 `$` 是最糟的选择 —— 看上去像「这次很便宜」。两种病因分开报，
 * 因为能做的动作完全不同（改配置 / 换端点）。
 */
function costNoteHint(
  note: CostNote | undefined,
  config: HarnessConfig,
  model: string,
): string | undefined {
  if (note === 'unpriced') return unpricedHint(config, model);
  if (note === 'unreported') {
    return '端点没有回报 token 计量 —— 本轮成本不可用，maxCostUsd 与 RSI 预算闸都不会生效（trace 里有 usage.missing 事件）。';
  }
  return undefined;
}

/** 没有成本读数时打空串，不打印 `$0` —— 那会被读成「免费」 */
function costSuffix(usd: number | undefined): string {
  if (usd === undefined) return '';
  return usd < 0.01 ? ` $${usd.toFixed(5)}` : ` $${usd.toFixed(3)}`;
}

/**
 * `harness eval` —— 跑评测集。
 *
 * `--save <path>` 存报告，之后用 `harness report <基线> <候选>` 过回归门：
 * 两条命令合起来就是「改之前跑一次、改之后跑一次」的完整用法，不需要人工比对数字。
 */
export async function evalCommand(ctx: CliContext): Promise<number> {
  // 先扫资产、再解调优：判官的缺省模型要看被测 agent。顺序也有讲究 —— **命令行本身
  // 不合法（`--timeout abc`）要先于工程的病报**，否则人拿着一条拼错的旗标去建用例。
  const assets = assetsOf(ctx);
  const tuning = tuningOf(ctx, assets);
  const only = csvFlag(ctx.flags, 'only');
  const remote = remoteRunnerOf(ctx);
  // 用例集为空是**工程的病**，先于「缺凭据」报：两者都要退出码 2，但一个人先看到
  // 「没有评测集」才知道该去建用例，而不是去配 key。
  assertCasesExist(ctx.config, only);
  if (remote === undefined) requireModel(ctx);
  const report = await runSuite({
    config: ctx.config,
    assets,
    ...(ctx.agent !== undefined ? { agent: ctx.agent } : {}),
    ...(only !== undefined ? { only } : {}),
    ...(boolFlag(ctx.flags, 'keep-traces') ? { keepTraces: true } : {}),
    ...(remote !== undefined ? { runner: remote } : {}),
    ...tuning,
  });

  // `--save` 不带值 ⇒ 写约定目录（看板读的那一个）；带值 ⇒ 用户说了算。
  //
  // 这是这段话存在的理由：约定目录若只写在看板里、而 CLI 要求人肉给出完整路径，
  // 「刚跑完评测，看板里 0 份报告」就是默认体验，且两侧都不报错。
  const saveArg = ctx.flags.save;
  let saved: string | undefined;
  if (saveArg !== undefined) {
    const target =
      saveArg === true
        ? joinPath(reportsDir(ctx.config), reportFileName())
        : resolve(ctx.root, saveArg);
    writeJson(target, report);
    saved = relativePath(ctx.root, target);
    say(`报告已写入 ${saved}`);
  }
  // 记账与 `--save` 无关：报告是**某一次**的快照，历史是**所有次**的走向。
  // 只在 `--save` 时记，等于「不存报告就没有历史」—— 而判断抖动恰恰只需要结果，
  // 不需要那份 JSON。`--no-history` 留给「试一下，别污染趋势」的场合。
  if (!boolFlag(ctx.flags, 'no-history')) recordHistory(ctx, report, saved);

  if (boolFlag(ctx.flags, 'json')) {
    json(report);
  } else {
    say(renderReport(report));
  }
  return report.passed === report.total ? 0 : 1;
}

/**
 * 把这次运行记进历史账本。失败只出声、不改变退出码。
 *
 * 理由是这条路径的**主产品是评测结论**，历史是它的旁证。磁盘只读、空间满、工程根在
 * 只读挂载上——这些都不该让「评测跑完了、结论正确」变成一次失败。但也不能一声不响：
 * 静默丢账的症状是几天后发现「抖动判定一直没生效」，而那时已经很难回溯是哪次开始丢的。
 */
function recordHistory(ctx: CliContext, report: EvalReport, saved: string | undefined): void {
  try {
    appendRun(ctx.config, report, { ...(saved !== undefined ? { report: saved } : {}) });
  } catch (e) {
    warn(`历史没记上（${describeError(e)}）—— 评测结果本身不受影响`);
  }
}

/**
 * `--remote <url>`：把评测打到**服务**上（A2A），断言与报告完全复用本地那套。
 *
 * token 只从环境变量取（`--token-env`，缺省 `HARNESS_REMOTE_TOKEN`）：
 * 令牌出现在命令行里会进 shell history 与进程列表，那是最常见的泄漏方式。
 */
function remoteRunnerOf(ctx: CliContext): CaseRunner | undefined {
  const baseUrl = strFlag(ctx.flags, 'remote');
  if (baseUrl === undefined) {
    // 给了 token-env 却没给 remote 是「以为自己在测远程」的典型形态，必须响亮
    if (strFlag(ctx.flags, 'token-env') !== undefined) {
      throw new HarnessError('config.invalid', '--token-env 只与 --remote 一起用');
    }
    // 同一条纪律：`--remote-world` 单独出现时什么都没发生，而它要放行的正是
    // 「带 expect_effects 的远程用例」—— 静默忽略等于让人以为已经放行了
    if (boolFlag(ctx.flags, 'remote-world')) {
      throw new HarnessError('config.invalid', '--remote-world 只与 --remote 一起用');
    }
    return undefined;
  }
  // 优先级：命令行 > 配置里的 `remote.tokenEnv` > 约定名。
  // 配置里有 remote 段却不认它的 tokenEnv，等于同一个服务要配两个变量名 —— 迟早有人配错
  const envName =
    strFlag(ctx.flags, 'token-env') ?? ctx.config.remote?.tokenEnv ?? 'HARNESS_REMOTE_TOKEN';
  const token = process.env[envName];
  if (token === undefined || token.trim() === '') {
    throw new HarnessError(
      'config.invalid',
      `远程评测需要凭据：设置环境变量 ${envName}（服务端的 api key），或用 --token-env 指定别的变量名`,
    );
  }
  const entryNote = entryPointNote({
    agentFlag: ctx.agent,
    configAgent: ctx.config.remote?.agent,
  });
  if (entryNote !== undefined) warn(entryNote);
  // 本地资产名单用来把服务报的 capability 分成技能与子 agent（`eval --remote` 也带资产，
  // 没有理由让它比 rsi 少一栏读数）
  const skillNames = new Set(assetsOf(ctx).skills.map((s) => s.name));
  return createRemoteRunner({
    baseUrl,
    token: token.trim(),
    ...(ctx.agent !== undefined ? { agentId: ctx.agent } : {}),
    skillNames,
    // 声明对方会带回世界快照。不传的后果不是「少一个优化」，而是预检**结构性**拒绝
    // 带 expect_effects 的用例 —— 旗标收下了、跑起来被忽略，正是本仓最恨的那种形状
    ...(boolFlag(ctx.flags, 'remote-world') ? { world: true } : {}),
  });
}

/**
 * `--remote` 没带 `--agent` 时，本次打的是**意图层**；而 `harness rsi --remote` 会强制
 * `config.remote.agent`。两条入口的通过率不可比，所以必须说出来。
 *
 * 为什么是警告而不是替用户补上 `--agent`：意图层本身就是要被测的东西之一 —— 派单错误
 * 只在 `<base>/a2a` 这条路上看得见（`routedTo` 也只有它有值）。把缺省改成直连，等于把
 * 「线上真实的入口」从评测里删掉。代价是两种读数长得一模一样：同一份资产、同一个服务，
 * 实测过 14/16（走路由）与 16/16（直连）的差别，而报告里除了 `routedTo` 没有别的线索。
 *
 * 两个断言在 `tests/cli.test.ts`：点了名（两条入口 + 该加的 flag），以及不该说话时不说话。
 */
export function entryPointNote(o: {
  readonly agentFlag: string | undefined;
  readonly configAgent: string | undefined;
}): string | undefined {
  if (o.agentFlag !== undefined) return undefined;
  if (o.configAgent === undefined) return undefined;
  return (
    '没带 --agent：这次打的是意图层（<base>/a2a，逐条派单），而 `harness rsi --remote` 会' +
    `强制 remote.agent=${o.configAgent}（<base>/agents/${o.configAgent}/a2a）—— ` +
    '两条入口的通过率不可比：同一份资产、同一个服务，结论可以差出好几条用例。' +
    `要和 RSI 的读数对照就加 --agent ${o.configAgent}；要专门测派单则保持现状（routedTo 只有这条路有值）`
  );
}

/**
 * 把 CLI 上的旋钮收成一份调优（含判官）。
 *
 * `assets` 是给判官的缺省模型用的（只写 `--judge` 时要拿被测 agent 的生效模型）。
 * 判官放进这里而不是各命令自己传：`harness rsi` 的基线、候选、留出集、regress
 * 四段跑的是同一份调优，**任一处漏传判官**，两边的通过率就差了一个判官的口味，
 * 而报告上看起来完全正常。
 */
export function tuningOf(ctx: CliContext, assets: AssetSet): SuiteTuning {
  const timeoutMs = numFlag(ctx.flags, 'timeout');
  const concurrency = numFlag(ctx.flags, 'concurrency');
  const retries = numFlag(ctx.flags, 'retries');
  const repeat = numFlag(ctx.flags, 'repeat');
  const judge = judgeOf(ctx, assets);
  return {
    ...(timeoutMs !== undefined ? { timeoutMs: positive(timeoutMs, '--timeout') } : {}),
    ...(concurrency !== undefined ? { concurrency: positive(concurrency, '--concurrency') } : {}),
    ...(retries !== undefined ? { retries: Math.max(0, Math.trunc(retries)) } : {}),
    ...(repeat !== undefined ? { repeat: positiveInt(repeat, '--repeat') } : {}),
    ...(judge !== undefined ? { judge } : {}),
  };
}

function positive(n: number, flag: string): number {
  if (n <= 0) throw new HarnessError('config.invalid', `${flag} 必须是正数（收到 ${n}）`);
  return n;
}

/**
 * 正整数 —— `--repeat` 专用。
 *
 * 不用 `Math.trunc` 抹平原值：`--repeat 2.5` 的意图不明（2 次还是 3 次？），静默取整会
 * 让「我以为采样了 3 次」与报告里的事实差一次，而采样次数正是判断区间的唯一依据。
 */
function positiveInt(n: number, flag: string): number {
  if (!Number.isInteger(n) || n <= 0) {
    throw new HarnessError('config.invalid', `${flag} 必须是正整数（收到 ${n}）`);
  }
  return n;
}

/**
 * 默认报告文件名：UTC 时间戳，冒号与点换成 `-`。
 *
 * 不用 `:` 是因为它在 Windows 上非法、在 URL 里要转义；不用 `T` 分隔日期与时间
 * 是因为看板把那串当文件名显示，人第一眼要能读出「这是哪天」。
 * 带毫秒：同一秒里连跑两次（脚本里很常见）不该互相覆盖。
 */
function reportFileName(): string {
  return `${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
}

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}
