/**
 * A2A 响应的**读取形状**（服务端契约的客户端侧）。
 *
 * 单独一个文件是文件长度守卫逼出来的，但边界本身也说得通：`remote.ts` 管「怎么发
 * 一次请求」，这个文件管「对方回的那坨 JSON 里哪些字段我们认、怎么解读」。
 * 加一个新读数（比如这次的 `toolCalls`）只该动这里。
 */

import type { ToolInvocation } from '../evals/tool-events.js';

export interface A2AMetadata {
  readonly routedTo?: string;
  readonly model?: string;
  readonly usage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly cacheReadTokens?: number;
    readonly cacheCreationTokens?: number;
    readonly totalTokens?: number;
    readonly costUsd?: number;
  };
  readonly iterations?: number;
  /**
   * 意图入口把「这次派给了哪个任务」放在**顶层**（`Message` 没有 A2A `Task` 的 `id`），
   * `dispatch.taskId` 是同一件事的嵌套写法。两者都要认：只认一个的话，另一边缺了就会
   * 把「读数缺失」当成「任务没有 id」，于是永远补不上 usage / toolCalls。
   */
  readonly taskId?: string;
  /**
   * 意图层的派单三态。**这是判成败的权威来源**：
   * `done` = 子任务跑完了、`needs_input` = 等人补信息、`accepted` = 还在跑、`failed` = 失败。
   * 没有它时只能靠正文猜（那是模型措辞），或者把「意图层正常收尾」误当成「任务成功」。
   */
  readonly dispatch?: {
    readonly status?: string;
    readonly agentId?: string;
    readonly taskId?: string;
    readonly reason?: string;
  };
  /**
   * 服务端在跑完之后带回来的**外部世界快照**（工具桩维护的那份状态）。
   *
   * 这是远程副作用断言的唯一来源：`expect_effects` 判的是「订单真的退了」，而那个事实
   * 只存在于跑它的那一侧（见 docs/evals.md「远程模式的世界快照」）。缺席 = 服务没报，
   * 此时那条断言**验不了**，要判失败而不是跳过。
   */
  readonly world?: Record<string, unknown>;
  /**
   * 服务端从 trace 里摘出来的能力调用（技能 / 子 agent / MCP 工具）。
   *
   * **缺席不等于空数组**：缺席是「对方没报（老服务 / 没 trace）」，空数组是
   * 「跑了但一个能力都没调」—— 后者对「该派单却自己答」这类失败正是证据。
   */
  readonly toolCalls?: ReadonlyArray<{
    readonly name?: string;
    readonly calls?: number;
    readonly errors?: number;
    readonly subagent?: boolean;
  }>;
  /**
   * 工具调用**总次数**，含普通 `@Tool`。
   *
   * 和上面那份数组不是一回事，两个都要有：数组回答「该改哪个文件」（归因要名字），
   * 这个数回答「到底有没有动手」。引擎只给技能 / 子 agent / MCP 工具建 capability span，
   * 普通工具只留 `tool.output` 事件 —— 而业务 agent 里绝大多数工具调用正是普通的。
   *
   * 缺席 = 老服务没报（不是 0 次）。空数组那种「跑了但一个能力都没调」的证据只在
   * 数组上有，这个数字上不存在歧义。
   */
  readonly toolCallCount?: number;
  /**
   * 工具调用**明细**（名字 + 入参，按真实顺序）。
   *
   * 前两个读数一个没名字（能力数组只覆盖 capability span）、一个没参数（次数是个数）。
   * 而远程断言要问的是「它退的是哪张单、金额对不对」「该拒绝的时候是不是真没发退款单」——
   * 只有这一份答得了。服务端手里有完整 trace，`tool.input` 事件上就带着这两样。
   *
   * 三态：缺席 = 老服务没报（验不了）；`[]` = 跑了但一次没调（这本身是证据）。
   */
  readonly toolInvocations?: ReadonlyArray<{
    readonly tool?: string;
    readonly input?: string;
  }>;
}

export interface A2AResult {
  readonly kind?: string;
  readonly id?: string;
  readonly status?: { readonly state?: string };
  readonly parts?: ReadonlyArray<{ readonly text?: string }>;
  readonly artifacts?: ReadonlyArray<{
    readonly parts?: ReadonlyArray<{ readonly text?: string }>;
  }>;
  readonly metadata?: A2AMetadata;
}

/**
 * 服务报的能力调用 → 「技能」「子 agent」两栏。
 *
 * 为什么要本地再分一次：引擎的 capability span 只标 `attributes.subagent`，
 * 技能与 MCP 工具在 span 上同形。名字归属只有持有资产清单的这一侧说得清，
 * 所以给了 `skillNames` 就精确过滤；没给（`eval --remote` 不带资产）时全按技能记 ——
 * 归因只会拿它去自己的资产名单里匹配，多一个不认识的名字无害，而**少报**会让
 * 归因退回到「无资产命中」，提案器于是去改主 agent 的 system。
 */
export function capabilitiesOf(
  md: A2AMetadata | undefined,
  skillNames: ReadonlySet<string> | undefined,
): { skills: string[]; subagents: string[] } {
  const skills: string[] = [];
  const subagents: string[] = [];
  for (const c of md?.toolCalls ?? []) {
    const name = c.name;
    if (name === undefined || name === '') continue;
    if (c.subagent === true) {
      subagents.push(name);
      continue;
    }
    if (skillNames === undefined || skillNames.has(name)) skills.push(name);
  }
  // 去重、保持首次出现序：报告里要的是「用过哪些」，不是「用了几次」
  return { skills: [...new Set(skills)], subagents: [...new Set(subagents)] };
}

/**
 * 「这一次评测的读数」的**唯一**取法。
 *
 * `supplied` 是补查 / 轮询拿回来的 **task** metadata，`md` 是 `message/send` 的响应。
 * 有 task 时以 task 为准：
 *
 * - `usage` 不能拿意图入口的那份：它是 router 自己那次 run（派单的判断成本），把它当成
 *   这条用例的成本会**系统性低估**，而低估会让成本门静默放过「贵了一倍」。任务没报就是
 *   `undefined`（未知），不拿 router 的数字顶上 —— 未知比一个看起来合法的错数安全。
 * - `toolCalls` 同理：router 根本不报它，只有 task 有。
 *
 * 直连模式（没有 dispatch / routedTo）下消息里的 usage 就是任务本体的，保留。
 */
export interface Readings {
  readonly usage: A2AMetadata['usage'];
  readonly toolCalls: A2AMetadata['toolCalls'];
  /** 工具调用总次数（含普通工具）。与上面数组是两个口径，见 `A2AMetadata.toolCallCount` */
  readonly toolCallCount: number | undefined;
  /** 工具调用明细（已转成本地形状）。缺席 = 对方没报，断言会判「验不了」而非「没调」 */
  readonly invocations: readonly ToolInvocation[] | undefined;
  readonly iterations: number | undefined;
  readonly model: string | undefined;
  /**
   * 世界快照。与 `usage` 不一样，这里**不拒绝意图层那一份**：意图层的 router 通常
   * 不碰业务工具，但直连模式（`--agent`）下它就是任务本体。谁报的就用谁的，
   * 缺席即未知 —— 而「未知」会被判成「验不了」，不会被当成「没改过」。
   */
  readonly world: Record<string, unknown> | undefined;
}

export function readingsOf(md: A2AMetadata, supplied: A2AMetadata | undefined): Readings {
  if (supplied === undefined) {
    return {
      usage: md.usage,
      toolCalls: md.toolCalls,
      toolCallCount: md.toolCallCount,
      invocations: invocationsOf(md.toolInvocations),
      iterations: md.iterations,
      model: md.model,
      world: md.world,
    };
  }
  const intent = md.routedTo !== undefined || md.dispatch !== undefined || md.taskId !== undefined;
  return {
    usage: supplied.usage ?? (intent ? undefined : md.usage),
    toolCalls: supplied.toolCalls ?? md.toolCalls,
    toolCallCount: supplied.toolCallCount ?? md.toolCallCount,
    invocations: invocationsOf(supplied.toolInvocations ?? md.toolInvocations),
    iterations: supplied.iterations ?? md.iterations,
    model: supplied.model ?? md.model,
    // 有 task 时以 task 为准（它才是跑任务的那次 run），没报再退回消息里那份
    world: supplied.world ?? md.world,
  };
}

/** 轮询用哪个 id：意图入口在 `taskId`（顶层或 dispatch 里），直连模式就是 task 的 `id` */
export function pollTaskIdOf(r: A2AResult): string | undefined {
  return (
    r.metadata?.taskId ?? r.metadata?.dispatch?.taskId ?? (r.kind === 'task' ? r.id : undefined)
  );
}

/**
 * 把服务报的明细转成本地形状。
 *
 * 为什么要补一个递增的 `at`：本地 `ToolInvocation` 靠它排序，而远端的时钟与本地
 * 不同源 —— 报过来的时间戳拿来跟本地时间比只会误导。顺序服务端已经排好了
 * （`tool.input` 事件的时间序），这里用下标**保序**即可，不冒充时间。
 */
function invocationsOf(raw: A2AMetadata['toolInvocations']): readonly ToolInvocation[] | undefined {
  if (raw === undefined) return undefined;
  return raw.map((i, index) => ({ tool: i.tool ?? '', input: i.input ?? '', at: index }));
}
