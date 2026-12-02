/**
 * 远程的**一轮**：发出去、等到终态、把对方的读数翻译成本地口径。
 *
 * 从 `remote.ts` 拆出（单定义 200 行守卫）。拆的理由不是行数本身：`createRemoteRunner`
 * 里同时住着「组装 runner 对象」与「一次 A2A 往返的全部状态机」（blocking 回非终态、
 * taskId 轮询、读数补查），两者混在一起时，改其中一个必须先读懂另一个。
 *
 * 这里的口径与 `remote.ts` 头注的四条纪律一致，局部补两条：
 *
 * - **blocking 也可能回非终态**：服务只在自己的等待窗口内阻塞，超时后回
 *   `dispatch.status = accepted` + taskId。那不是失败，只是「还在跑」；直接判失败会把
 *   一个正在变长的正常任务记成退化。
 * - **补查失败不改变这一轮的成败**：任务已经跑完了，读数如实记为未知 —— 绝不填 0，
 *   那个 0 会让「没读数」与「真的免费」在报告里变成同一个数。
 */

import type { Trace } from '@migor/agentia';
import type { CostNote, RunOutcome } from '../runner.js';
import type { StopReason } from '../trace/stop-reason.js';
import { type A2AClient, isPending } from './remote-a2a.js';
import { type A2AResult, capabilitiesOf, pollTaskIdOf, readingsOf } from './remote-metadata.js';

export const EMPTY_TRACE: Trace = {
  traceId: 'remote',
  rootSpanId: 'remote',
  spans: [],
  status: 'ok',
  totalUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
};

export interface TurnArgs {
  readonly client: A2AClient;
  readonly task: string;
  readonly contextId: string;
  /** 第几轮（从 1 起），进 `messageId` —— 服务端只认那个 id 做幂等 */
  readonly turn: number;
  readonly messageId: string;
  readonly rpcId: string;
  /** 本地资产里的技能名，用来把 `toolCalls` 分成技能与子 agent */
  readonly skillNames: ReadonlySet<string> | undefined;
  readonly startedAt: number;
}

export interface TurnResult {
  readonly outcome: RunOutcome;
  /** 服务报的模型名；`undefined` = 这一轮没报 */
  readonly model: string | undefined;
  /** 最近一轮的世界快照；`undefined` = 这一轮没报（与「世界是空的」不是一回事） */
  readonly world: Record<string, unknown> | undefined;
}

export async function runTurn(args: TurnArgs): Promise<TurnResult> {
  const { client } = args;
  const first = await client.send({
    contextId: args.contextId,
    text: args.task,
    messageId: args.messageId,
    rpcId: args.rpcId,
  });
  const md = first.metadata ?? {};
  // 服务只在自己的等待窗口内阻塞（意图入口等超时后回 `dispatch.status = accepted`
  // + taskId）。那不是失败，只是「还在跑」—— 拿 taskId 等到终态，再按同一个 `okOf` 判
  const pollId = pollTaskIdOf(first);
  const stillRunning = isPending(first.status?.state) || md.dispatch?.status === 'accepted';
  const polled =
    pollId !== undefined && stillRunning ? await client.waitTerminal(pollId) : undefined;
  const r = polled ?? first;
  // 派单状态描述的是「意图层那一等的结果」，轮询到终态后已经过期（`accepted` 会让
  // 已完成的任务被判失败）—— 有终态 task 时不再看它，成败只看 task 状态
  const dispatchStatus = polled === undefined ? md.dispatch?.status : undefined;

  // 意图入口的 Message 只带 router 自己那次 run 的 usage、也不带 toolCalls：缺读数时
  // 用 taskId 补一次 `tasks/get`。直连模式的 blocking 结果本身就是完整的 A2A task，
  // 不重复请求
  const supplyId = md.taskId ?? md.dispatch?.taskId;
  const needsSupply =
    polled === undefined && (md.usage === undefined || md.toolCalls === undefined);
  const supplied =
    polled?.metadata ??
    (needsSupply && supplyId !== undefined
      ? await client.getTask(supplyId).then(
          (t) => t.metadata,
          () => undefined,
        )
      : undefined);

  const readings = readingsOf(md, supplied);
  const caps = capabilitiesOf(
    readings.toolCalls !== undefined ? { toolCalls: readings.toolCalls } : {},
    args.skillNames,
  );

  const u = readings.usage;
  const total =
    u?.totalTokens ??
    (u?.inputTokens ?? 0) +
      (u?.outputTokens ?? 0) +
      (u?.cacheReadTokens ?? 0) +
      (u?.cacheCreationTokens ?? 0);
  const trace: Trace = {
    ...EMPTY_TRACE,
    traceId: r.id ?? 'remote',
    rootSpanId: r.id ?? 'remote',
    totalUsage: {
      inputTokens: u?.inputTokens ?? 0,
      outputTokens: u?.outputTokens ?? 0,
      cacheReadTokens: u?.cacheReadTokens ?? 0,
      cacheCreationTokens: u?.cacheCreationTokens ?? 0,
      ...(u?.costUsd !== undefined ? { costEstimate: u.costUsd } : {}),
    },
  };
  const costNote: CostNote | undefined =
    u === undefined ? 'unreported' : u.costUsd === undefined ? 'unpriced' : undefined;
  const ok = okOf(r.status?.state, dispatchStatus);

  return {
    model: readings.model,
    world: readings.world,
    outcome: {
      text: textOf(r),
      ok,
      stopReason: stopReasonOf(r.status?.state, dispatchStatus),
      iterations: readings.iterations ?? 0,
      trace,
      tokens: total,
      costUsd: u?.costUsd,
      costNote,
      durationMs: Date.now() - args.startedAt,
      error: ok
        ? undefined
        : {
            type: `remote:${dispatchStatus ?? r.status?.state ?? 'unknown'}`,
            message:
              (polled === undefined ? md.dispatch?.reason : undefined) ??
              `远程任务结束于 ${dispatchStatus ?? r.status?.state ?? '未知状态'}`,
          },
      // 实际承接任务的 agent：这是 `routeAccuracy` 的唯一真值来源。
      // 优先 dispatch（意图层明确说派给了谁），其次 routedTo（老服务的字段名）
      ...(md.dispatch?.agentId !== undefined
        ? { agent: md.dispatch.agentId }
        : md.routedTo !== undefined
          ? { agent: md.routedTo }
          : {}),
      /**
       * 意图层派给了谁 —— 对**归因**来说是「走过这个失败的资产」。不报它，归因只能
       * 退回到「偏向改（无资产命中）」，提案器于是去改主 agent 的 system；单 agent
       * 的服务上看不出差别（回退目标就是那个 agent），多 agent 时就会改错文件。
       * 只在意图层路径上报（那里 router 是编排者、agent 是被委派者，与本地 subagent
       * 同构）；直连模式（`--agent`）下对方就是主 agent，报成 subagent 会让归因绕一圈。
       */
      skills: caps.skills,
      subagents:
        caps.subagents.length > 0
          ? caps.subagents
          : md.dispatch?.agentId !== undefined
            ? [md.dispatch.agentId]
            : [],
      // 工具调用总次数：**只能由服务报**。那份 trace 是合成的（无 spans / 事件），
      // 在上面跑 `runSummary` 恒定得 0 —— 那会把「这一侧算不出来」印成「一次都没调」。
      // 与 `skills` 的区别：`toolCalls` 数组只覆盖技能 / 子 agent / MCP 工具，
      // 业务 agent 的普通工具只在这个数里。没报就是 `undefined`（不显示），不是 0
      behavior: { toolCalls: readings.toolCallCount },
      // 工具明细：合成 trace 上没有事件，不交过来则远程的工具断言只能判「无调用」
      ...(readings.invocations === undefined ? {} : { invocations: readings.invocations }),
    },
  };
}

function textOf(r: A2AResult): string {
  let text = '';
  for (const p of r.parts ?? []) text += p.text ?? '';
  for (const a of r.artifacts ?? []) for (const p of a.parts ?? []) text += p.text ?? '';
  return text;
}

/**
 * 远程 → 本地 `ok` 口径。
 *
 * 优先级：派单三态 > task 状态 > 「有正文就算跑完」。
 * 最后那一档只给老服务兜底（那时意图层返回的是纯 Message）—— 它把「意图层自己跑完了」
 * 当成「任务成功」，是**已知的乐观**；新服务都会带 dispatch，走不到这里。
 */
function okOf(state: string | undefined, dispatchStatus: string | undefined): boolean {
  if (dispatchStatus !== undefined) return dispatchStatus === 'done';
  if (state !== undefined) return state === 'completed';
  return true;
}

function stopReasonOf(state: string | undefined, dispatchStatus: string | undefined): StopReason {
  if (dispatchStatus !== undefined) {
    switch (dispatchStatus) {
      case 'done':
        return 'end_turn';
      case 'needs_input':
        return 'suspended';
      case 'accepted':
        return 'accepted';
      default:
        return 'error';
    }
  }
  // 与本地 `StopReason` 对齐的近似：本地正常收尾是 end_turn、异常有各自的名字。
  // 远程只有 A2A 的四个状态，这里如实映射（`input-required` 就是挂起，不是失败）
  switch (state) {
    case 'completed':
      return 'end_turn';
    case 'failed':
      return 'error';
    case 'canceled':
      return 'cancelled';
    case 'input-required':
      return 'suspended';
    default:
      return 'unknown';
  }
}
