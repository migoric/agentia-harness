import type { Trace } from '@migor/agentia';
import { HarnessError } from '../../errors.js';
import type { CaseRunner } from '../case-runner.js';
import type { RunOutcome } from '../runner.js';
import { costOf } from '../trace/cost.js';
import { mergeTraces } from '../trace/trace-merge.js';
import { mergeToolReadings } from '../turn-merge.js';
import { A2AClient, messageIdOf } from './remote-a2a.js';
import { EMPTY_TRACE, runTurn } from './turn.js';

/**
 * 把 **远程服务** 当一个 runner 用：`harness eval --remote <url>` 的实现。
 *
 * 为什么值得存在：本地评测证明的是「提示词在本地装配下好不好」，而线上跑的是
 * **服务里的那份装配**（鉴权、租户配额、意图层派单、真模型）。两者共用 `check()` /
 * 报告结构 / 回归门，但跑的是不同的东西 —— 只评本地会出现「本地全绿、线上答非所问」。
 *
 * 四条刻意的口径：
 *
 * 1. **只走 A2A，不走服务的内部 API**。A2A 是对外契约（`message/send` + artifacts +
 *    metadata），评测读它才等于读「客户端能看到的那一面」。
 * 2. **`tokens` / `costUsd` 只从对方报的 `metadata.usage`（或补查回来的 task 读数）拿**。
 *    拿不到就是 `undefined` + `costNote: 'unreported'`（报告里 `costKnown: false`）——
 *    绝不用本地估算补一个数，那会让「远程这条用例很贵」变成看不见的事。
 * 3. **`iterations` 报 0 而不是猜**。轮次不是 A2A 的字段；服务若在 metadata 里给了
 *    `iterations` 就用它，没给就 0（报告里「0 轮」是一个明确的缺失信号，不是一个读数）。
 * 4. **多轮必须共用 `contextId`**（`runTurns`）。换 id 就是换会话，历史接不上、多轮用例
 *    只测到第一轮；中途某轮非正常收尾就中止，别在真实会话里不会出现的上下文上继续作答。
 *    （此前这里是「多轮直接拒绝」—— 那已过期：`runTurns` 支持多轮，`contextId` 固定。）
 * 5. **重试必须幂等**。每次 `message/send` 都带 `messageId`（同一逻辑请求重试时不变），
 *    429/502/503/504 才退避重发；blocking 回了 `working` / `submitted` 不代表失败，
 *    要拿 taskId 走 `tasks/get` 等到终态（见 `remote-a2a.ts`）。
 * 6. **缺读数就去要一次，要不到就标未知**。意图入口只报 router 自己的 `usage`、也不报
 *    `toolCalls`；有 taskId 时用 `tasks/get` 补，补不到就是 `undefined`（`costKnown:false`），
 *    绝不填一个 0 —— 那个 0 会让成本门静默失效。
 */
export interface RemoteRunnerOptions {
  /** 服务根地址，如 `http://192.168.31.112:18080` */
  readonly baseUrl: string;
  /** `authorization: Bearer <token>` */
  readonly token: string;
  /**
   * 打到哪个入口：
   * - 不给 ⇒ `<base>/a2a`（**意图层**，会经过派单，`routedTo` 才有意义）
   * - 给了 ⇒ `<base>/agents/<id>/a2a`（直连那个 agent）
   */
  readonly agentId?: string | undefined;
  /**
   * 本地资产里的技能名，用来把服务报的 `toolCalls` 分成「技能」与「子 agent」。
   *
   * 引擎的 capability span 只标「是不是子 agent」，不区分技能与 MCP 工具 ——
   * 名字归属只有持有资产清单的这一侧说得清。不给时全部按技能记（见 `capabilitiesOf`）。
   */
  readonly skillNames?: ReadonlySet<string> | undefined;
  /** 一次调用的总预算（毫秒，缺省 5 分钟）：含退避重试与 tasks/get 轮询，不是每个请求一份 */
  readonly timeoutMs?: number | undefined;
  /** 测试注入：与 `rsi/verify` 的 `FetchLike` 同形（只接受字符串地址） */
  readonly fetchImpl?: ((url: string, init?: RequestInit) => Promise<Response>) | undefined;
  /** 测试注入：让退避与轮询不真的等（缺省 setTimeout） */
  readonly sleepImpl?: ((ms: number) => Promise<void>) | undefined;
  /**
   * 对方会不会在 A2A metadata 里带回**世界快照**（`--remote-world`）。
   *
   * 缺省 `false`。这不是保守，是让「验不了」变成**跑之前**的错误：没声明时预检会拒绝
   * 带 `expect_effects` 的用例，而不是让它们跑成一片红 —— 人会去改提示词，而病因在配置。
   */
  readonly world?: boolean | undefined;
}

/** 每轮一个派生 id：单轮用它当 contextId，多轮共用一个（见 runTurns 的注释） */
function newContextId(): string {
  return `eval-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function createRemoteRunner(opts: RemoteRunnerOptions): CaseRunner {
  const base = opts.baseUrl.replace(/\/+$/, '');
  const path = opts.agentId === undefined ? '/a2a' : `/agents/${opts.agentId}/a2a`;
  const url = `${base}${path}`;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 5 * 60_000;
  // 远程模型名在**第一次运行后**才有：`model` 是只读属性，但报告要在跑完之后才读它，
  // 所以用一个可变的持有对象（构造期它只能是 unknown —— 那正是诚实的初始值）
  const seen: { model?: string } = {};
  /**
   * 最近一轮结束时服务报回来的世界快照。
   *
   * 只存「最近一轮」：多轮用例要的是终态（第 3 轮之后订单是什么样），中间轮的世界
   * 已经过期 —— 而把每一轮都留着会让「这条用例的终态」变成一个数组，断言不知道该读哪个。
   * `undefined` 是**这一轮服务没报**，与「世界是空的」不是一回事。
   */
  let lastWorld: Record<string, unknown> | undefined;

  const runner: CaseRunner = {
    agent: {
      name: opts.agentId === undefined ? 'remote:intent' : `remote:${opts.agentId}`,
      version: 1,
    },
    get model() {
      return seen.model;
    },
    // 能力位：声明了才可能在预检里放行副作用断言（见 `CaseRunner.worldCapability`）
    worldCapability: opts.world === true ? 'reported' : 'none',
    // 远程由服务的意图层派单，`routedTo` 是服务报回来的事实（不是本地那条恒等赋值）
    routeObservable: true,
    /**
     * 服务报过就返回它，没报就 `undefined` —— 后者会让 `check` 把这条断言判失败
     * （「验不了」不是「验过、通过了」）。刻意不返回 `{}`：空对象会让断言报
     * 「世界里没有这个键」，把那句话读成「模型没做」，而真实原因是服务没报。
     */
    snapshotWorld() {
      return lastWorld;
    },
    run(task, runOpts) {
      return sendOnce(task, newContextId(), 1, runOpts?.signal);
    },
    /**
     * 多轮：**同一个 contextId** 连续发。
     *
     * 这是 A2A 的会话语义 —— 换 contextId 就是换会话，历史接不上；而多轮用例测的
     * 恰恰是「它记不记得上一轮」。中途某轮非正常收尾就中止：后面几轮会在一个真实
     * 会话里不会出现的上下文上作答，那种结果既不能当失败证据（病根在前面），
     * 也不能当通过（它测的不是用户会遇到的事）。
     */
    async runTurns(turns, runOpts) {
      if (turns.length === 0) {
        throw new HarnessError('config.invalid', 'runTurns 至少需要一轮');
      }
      const blank = turns.findIndex((t) => t.trim() === '');
      if (blank !== -1) {
        throw new HarnessError('config.invalid', `第 ${blank + 1} 轮是空的`);
      }
      const contextId = newContextId();
      const parts: RunOutcome[] = [];
      let threwAt: number | undefined;
      let thrown: RunOutcome['error'];
      for (const [i, task] of turns.entries()) {
        let out: RunOutcome;
        try {
          out = await sendOnce(task, contextId, i + 1, runOpts?.signal);
        } catch (e) {
          threwAt = i;
          thrown = { type: 'remote', message: e instanceof Error ? e.message : String(e) };
          break;
        }
        parts.push(out);
        if (!out.ok && i < turns.length - 1) break;
      }

      const failedAt = parts.findIndex((p) => !p.ok);
      const failedIndex = failedAt === -1 ? (threwAt ?? -1) : failedAt;
      // 一轮都没跑成时给一条 error 状态的空 trace：下游断言与成本口径照常工作，
      // 而「status: error」让「什么都没跑」与「跑完了但没内容」在报告里能分开
      const merged =
        parts.length === 0
          ? ({ ...EMPTY_TRACE, status: 'error' } as Trace)
          : mergeTraces(parts.map((p) => p.trace));
      // 用每轮自报的 tokens 累加，而不是从合并后的 trace 重算：
      // 对方只给 `totalTokens`（不给四项拆分）时，trace 的四项是 0，重算会把钱算没
      const tokens = parts.reduce((sum, p) => sum + p.tokens, 0);
      const cost = costOf(merged);
      const last = parts[parts.length - 1];
      const tools = mergeToolReadings(parts);
      return {
        text: last?.text ?? '',
        ok: failedIndex === -1,
        stopReason:
          parts[failedIndex]?.stopReason ??
          (failedIndex === -1 ? (last?.stopReason ?? 'end_turn') : 'error'),
        iterations: parts.reduce((sum, p) => sum + p.iterations, 0),
        trace: merged,
        tokens,
        costUsd: cost,
        costNote: parts.length === 0 ? 'unreported' : (last?.costNote ?? undefined),
        durationMs: parts.reduce((sum, p) => sum + p.durationMs, 0),
        error: thrown ?? parts.find((p) => p.error !== undefined)?.error,
        // 多轮：每轮各报一份，合并去重。去重是必须的 —— 同一技能在 5 轮里被调 5 次，
        // 报告里「用过哪些技能」不该是同一个名字出现 5 次
        skills: [...new Set(parts.flatMap((p) => p.skills))],
        subagents: [...new Set(parts.flatMap((p) => p.subagents))],
        ...tools,
        ...(seen.model !== undefined ? { model: seen.model } : {}),
        ...(last?.agent !== undefined ? { agent: last.agent } : {}),
        turns: turns.length,
        ...(failedIndex === -1 ? {} : { failedTurn: failedIndex + 1 }),
      };
    },
  };

  /**
   * 发一轮 —— 只做「建客户端 / 调一次 / 把两个闭包状态写回」。
   *
   * `turn` 从 1 起，进 `messageId` —— 服务端只认那个 id 做幂等（见 `messageIdOf`）。
   * 状态机（blocking 非终态、taskId 轮询、读数补查、口径映射）全在 `turn.ts`。
   */
  async function sendOnce(
    task: string,
    contextId: string,
    turn: number,
    signal: AbortSignal | undefined,
  ): Promise<RunOutcome> {
    const startedAt = Date.now();
    const client = new A2AClient({
      url,
      token: opts.token,
      fetchImpl,
      timeoutMs,
      ...(signal !== undefined ? { externalSignal: signal } : {}),
      ...(opts.sleepImpl !== undefined ? { sleep: opts.sleepImpl } : {}),
    });
    try {
      const r = await runTurn({
        client,
        task,
        contextId,
        turn,
        messageId: messageIdOf(contextId, turn, task),
        rpcId: `harness-${startedAt}`,
        skillNames: opts.skillNames,
        startedAt,
      });
      if (r.model !== undefined) seen.model = r.model;
      // 每轮覆盖而不是「有就留」：最后一轮没报世界时，继承上一轮的旧快照会让终态断言
      // 读到一个过期的世界然后通过 —— 那是最坏的一种绿
      lastWorld = r.world;
      return r.outcome;
    } finally {
      client.dispose();
    }
  }

  return runner;
}
