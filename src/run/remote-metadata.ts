/**
 * A2A 响应的**读取形状**（服务端契约的客户端侧）。
 *
 * 单独一个文件是文件长度守卫逼出来的，但边界本身也说得通：`remote.ts` 管「怎么发
 * 一次请求」，这个文件管「对方回的那坨 JSON 里哪些字段我们认、怎么解读」。
 * 加一个新读数（比如这次的 `toolCalls`）只该动这里。
 */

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
  readonly iterations: number | undefined;
  readonly model: string | undefined;
}

export function readingsOf(md: A2AMetadata, supplied: A2AMetadata | undefined): Readings {
  if (supplied === undefined) {
    return { usage: md.usage, toolCalls: md.toolCalls, iterations: md.iterations, model: md.model };
  }
  const intent = md.routedTo !== undefined || md.dispatch !== undefined || md.taskId !== undefined;
  return {
    usage: supplied.usage ?? (intent ? undefined : md.usage),
    toolCalls: supplied.toolCalls ?? md.toolCalls,
    iterations: supplied.iterations ?? md.iterations,
    model: supplied.model ?? md.model,
  };
}

/** 轮询用哪个 id：意图入口在 `taskId`（顶层或 dispatch 里），直连模式就是 task 的 `id` */
export function pollTaskIdOf(r: A2AResult): string | undefined {
  return (
    r.metadata?.taskId ?? r.metadata?.dispatch?.taskId ?? (r.kind === 'task' ? r.id : undefined)
  );
}
