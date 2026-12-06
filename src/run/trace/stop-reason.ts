/**
 * 「一次运行是怎么结束的」—— 评测里所有这类问题的唯一答案。
 *
 * 单独一个模块而不是躺在 `types.ts` 里：它是**横跨两层的词表**（引擎定义一半、
 * harness 定义另一半），run 层与 evals 层都要读，而 `types.ts` 是评测模型的形状。
 * 混在一起会让「改一个收尾原因」变成「改评测模型」的观感，改的人会犹豫。
 *
 * 词表的价值不在枚举本身，在于**它让「非终态」可以被断言**：
 * `expect_stop: [suspended]` 之前写不出来，因为判定只有布尔 `ok`，而挂起天然
 * `ok: false` —— 于是审批类 agent 一测就红，没人写这类用例，非终态面成了盲区。
 */
import type { AgentStopReason } from '@migor/agentia';

/**
 * 引擎不会产生、但 harness 自己会报的收尾原因。
 *
 * 它们全部发生在**引擎还没开口**的时候 —— 用例根本没跑成，或远程 runner 只能
 * 转述一个它自己也没把握的状态。混进 `AgentStopReason` 是错的（引擎的联合类型
 * 是它自己的契约），但评测必须能表达它们，否则「没跑起来」会被写成 `error`，
 * 而那正是 RSI 判断「这是回归还是环境挂了」的依据。
 */
const HARNESS_STOP_REASONS = ['threw', 'timeout', 'accepted', 'cancelled', 'unknown'] as const;

/**
 * 一次运行的收尾原因。
 *
 * 为什么不是裸 `string`（2026-11-30 之前就是）：`stopReason` 此前只被当成给人看的
 * 附带信息，判定只看布尔 `ok`。于是「挂起等审批」和「网关 500」在报告里长成同一个
 * `ok: false`，而它们要的处置完全相反 —— 前者是 agent 做对了（HITL 就该挂起），
 * 后者是环境挂了。把二者混成一个布尔，等于把「审批类 agent 能不能测」判成「不能」。
 *
 * 引擎那半用 `AgentStopReason` **原样引入**而不是抄一遍：它加成员时这里自动跟上，
 * `tests/types/stop-reason.types.ts` 钉住这个关系。抄一遍就会在下次引擎加值时静默
 * 漏掉新成员，而漏掉的成员恰好会落进「失败」。
 */
export type StopReason = AgentStopReason | (typeof HARNESS_STOP_REASONS)[number];

/**
 * 词表全量（加载期校验 `expect_stop` 用）。
 *
 * 刻意与类型**分开维护**：类型在编译期挡住写错的字面量，这份数组在运行期挡住
 * Markdown 里手写的错拼（`expect_stop: suspend` 若被静默接受，这条用例永远不通过，
 * 而报告只会说「期望 suspended，实际 suspended」—— 错拼和真失败长得一模一样）。
 */
export const STOP_REASONS: readonly StopReason[] = [
  'end_turn',
  'stop_sequence',
  'max_tokens',
  'model_context_window_exceeded',
  'refusal',
  'pause_turn',
  'max_iterations',
  'result_missing',
  'aborted',
  'budget_exceeded',
  'tool_use_no_blocks',
  'unknown_stop_reason',
  'error',
  'suspended',
  ...HARNESS_STOP_REASONS,
];

/** `expect_stop` 的加载期守卫：错拼必须当场炸，不能变成一条永远不通过的用例 */
export function isStopReason(v: string): v is StopReason {
  return (STOP_REASONS as readonly string[]).includes(v);
}

/**
 * 哪些收尾原因意味着**机器没把结果交出来** —— 与「跑了但没做对」是两回事。
 *
 * 放在词表旁边，因为它回答的正是词表上的一个问题：「这一次运行有没有产出可判的
 * 结果」。`aborted` / `suspended` / `refusal` 都是**跑成了**的一次运行（用户取消、
 * 等审批、模型拒答），它们的修法可能落在资产上；只有这三个说明引擎、端点或超时
 * 没交结果，该修的是环境。
 *
 * **唯一一份清单。** 三个读者都从这里取：
 * - `evals/run/broken.ts` —— 回归门、Fisher 分母、修复判定、RSI 归因；
 * - `evals/report/history.ts` —— 抖动账本要把这类运行排除在「同条件矛盾」之外；
 * - `rsi/verify/regress.ts` —— 采纳后的回归监测。
 *
 * 此前它们各抄了一份字面量。抄的那份不会报错：某个新收尾原因（比如网关失败单列
 * 成 `gateway_error`）加进来时，漏掉它只会让一次环境故障被当成资产缺陷 —— 于是
 * 一轮提案去改一句无辜的提示词，或者 `--revert` 回滚一条真的修好了东西的改动。
 *
 * 类型是 `ReadonlySet<string>` 而不是 `ReadonlySet<StopReason>`：读者会拿到**老报告**
 * 里的值（旧版本写过裸字符串），那不该在判据里崩，只该被判成「不在清单里」。
 */
export const BROKEN_STOP_REASONS: ReadonlySet<string> = new Set(['error', 'threw', 'timeout']);
