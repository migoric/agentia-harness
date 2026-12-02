/**
 * 工具桩的**形状** —— 一个 `tools/*.json` 读出来之后是什么。
 *
 * 与 `stub-file.ts`（怎么读、怎么校验）、`tool-stub.ts`（扫目录）、
 * `stub-template.ts`（运行期插值）分开是刻意的：这里只有类型与常量，没有行为，
 * 所以它能被加载期与运行期同时引用而不会把两者粘起来。
 */

/**
 * 入参 schema 的**本地**副本，结构上与 agentia 的 `JsonSchema` 兼容。
 *
 * 不直接 import 上游类型：架构守卫要求 `assets/` 是纯文件层（不拉起模型 SDK），
 * 这样「扫目录 + 校验 + 算指纹」这一套能被任何纯文件工具复用。赋值给真正的
 * `JsonSchema` 发生在 `run/stub-tool.ts` 那一侧 —— 结构调整（上游加字段）时
 * 类型检查会在**那里**报错，正是我们希望它报的地方。
 */
export interface StubSchema {
  type: string;
  description?: string;
  properties?: Record<string, StubSchema>;
  required?: string[];
  additionalProperties?: boolean;
  /** 上游 `JsonSchema` 有这个索引签名，缺了它结构上就赋不过去（见上面的说明） */
  [key: string]: unknown;
}

/**
 * 一条副作用。两种，语义完全不同：
 *
 * - `set`：写世界（`orders.42.status=refunded`）—— 状态变化；
 * - `advance`：推进虚拟时钟（`3d`）—— 时间流逝。
 *
 * 为什么时间要单独一条而不是 `set clock.now=...`：算「三天后」需要读当前时刻再格式化，
 * 而副作用模板只做字符串插值。让桩写死一个绝对时间，用例就没法从别的起点算起了。
 */
export type StubEffect =
  | {
      readonly kind: 'set';
      /** 要写的点分路径，可含 `{{args.x}}` 插值（如 `orders.{{args.orderId}}.status`） */
      readonly set: string;
      /** 写入值，可含 `{{args.x}}` 与 `{{world.path}}` 插值 */
      readonly to: string;
    }
  | {
      readonly kind: 'advance';
      /** 推进的毫秒数（负数 = 往回退，用来构造「T-1」这类前置时间） */
      readonly ms: number;
      /** 原始写法（`3d`），进错误信息与指纹 —— `259200000` 在报告里读不出意图 */
      readonly raw: string;
    };

/**
 * 入参规范化的三种操作 —— **只有这三种，因为它们全部是「真实工具确实会做」的**。
 *
 * 存在的理由不是洁癖：真实 `lookup_invoice` 的入参是 `invoiceId.trim().toUpperCase()`，
 * 客户写 `inv-1001` 真实系统查得到。桩若按原样查世界，同一个客户请求在评测里会抛错，
 * 于是「大小写与空格容错」这条真实能力在评测里**根本不可见** —— 而它恰恰是客服类
 * agent 最常见的用户输入形态。
 *
 * 刻意不做「去内部空格」「全角转半角」之类：那些要么改变语义，要么没有公认实现，
 * 写进桩会让人以为默认就该这样。
 */
export type NormalizeOp = 'trim' | 'upper' | 'lower';

export interface ToolStubAsset {
  readonly name: string;
  /** 进工具列表的描述 —— 模型靠它决定什么时候调 */
  readonly description: string;
  /** 入参 schema；`undefined` = 无参工具 */
  readonly inputSchema: StubSchema | undefined;
  /** 返回值模板，可含 `{{args.x}}` 与 `{{world.path}}` 插值 */
  readonly returns: string;
  readonly effects: readonly StubEffect[];
  /**
   * 世界查不到时回的**业务话术**（缺省 `undefined` = 照旧抛错）。
   *
   * 为什么需要它（2026-12-02 在真实 `billing` 资产上被证伪）：「查不到」在真实业务里
   * 是一条**正常分支**（票号不存在、单号写错），返回的是 `没有找到发票 X（请确认票号）`
   * 这种给人看的话；而抛错在模型眼里是「系统故障」，它会回答「系统返回错误，拿不到金额」，
   * 处置完全不同（核对票号 vs 报障）。
   *
   * 只允许 `{{args.*}}`：话术里再引用世界路径，就又回到「查不到时还查不到」的循环。
   */
  readonly notFound: string | undefined;
  /** 入参规范化（键必须在 `input` 里）。缺省 `{}` = 原样使用实参 */
  readonly normalize: Readonly<Record<string, readonly NormalizeOp[]>>;
  /**
   * 调用后是否**挂起等人工审批**（`'required'`）。
   *
   * 与 `effects` 的关系是互斥的：审批通过前世界不动，所以「未批」的读数是
   * `expect_stop: [suspended]` + 世界保持 seed 值；真实业务里 `issue_refund`
   * 就长这样（`approval: 'required'`）。
   *
   * 为什么这个字段必须存在：harness 早已有 `suspended` 这个收尾原因与 `expect_stop`
   * 断言，但**没有任何东西会产生它** —— 桩不声明审批，引擎就永远不挂起，于是
   * 「审批类 agent 能不能测」这个问题的答案一直是「写了也永远不通过」。
   */
  readonly approval: 'required' | undefined;
  /**
   * 这个桩「慢」多久（毫秒，缺省 0）。
   *
   * 存在的理由：`expect_max_duration_ms` 判 SLA，但如果没有一个真会慢的工具，那条断言
   * 永远只有「快」和「更慢一点」两种读数，超时路径（模型会不会重试、会不会胡编一个
   * 「处理中」）根本没被测到过。
   *
   * 上限 5 秒（加载期拦）：桩是模拟器，不是压测工具。真需要更长的等待，用 `advance`
   * 推进虚拟时钟 —— 那个不烧真实时间。
   */
  readonly latencyMs: number;
  /**
   * 行为指纹（name / description / schema / returns / effects / notFound / normalize /
   * approval）—— **不含路径**。
   *
   * 与资产指纹同一条纪律：把 `tools/refund.json` 改名成 `tools/01-refund.json`
   * 不该让两份报告失去可比性。判定标准没动，动的只是文件放哪。
   */
  readonly fingerprint: string;
  readonly path: string;
}

/** 桩文件认得的键 —— 多写一个会让「声明了但没生效」变成静默故障 */
export const STUB_KEYS: readonly string[] = [
  'name',
  'description',
  'input',
  'required',
  'returns',
  'effects',
  'not_found',
  'normalize',
  'approval',
  'latency_ms',
];

/** 审批挂起的唯一允许值 —— 写成 `true` / `'yes'` 会让「声明了但没挂起」静默发生 */
export const APPROVAL_REQUIRED = 'required';
