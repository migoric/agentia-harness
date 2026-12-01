/**
 * 变更清单（AHE 的 decision observability）—— 每一次采纳都要能回答**五个**问题：
 * 依据是什么、判断哪里坏了、期望发生什么、可能坏在哪里、**这次验证证明不了什么**。
 *
 * 没有它时，journal 只留「before/after + 通过率涨了」：三个月后的人看到一个改动的
 * 文本，看不出当时为什么相信它有用，也就无法判断现在该不该保留。
 *
 * 清单在**提案时**就写好（验证之前），不是事后补的解释 —— 事后写等于让结果污染假设。
 *
 * 独立成文件（2026-11-28，从 types.ts 搬出）的理由有两个，缺一不可：
 * 1. 断 `types ↔ manifest` 的类型级环（types.ts 要本类型，manifest.ts 要 FailureMode）；
 *    本文件不 import 任何 rsi 模块，谁都能引。
 * 2. types.ts 顶在 400 行守卫上，而本类型还要长（unverified）。
 * types.ts 继续 re-export，老导入路径不变。
 */
export interface ChangeManifest {
  /** 证据引用：`mode:<id>` / `case:<用例名>` / `trace:<traceId>` */
  readonly evidence: readonly string[];
  /**  hypothesis：我们判断哪个失败机制在起作用 */
  readonly hypothesis: string;
  /** prediction：改动后应该观察到什么（验证时逐条对照） */
  readonly prediction: string;
  /** risk：这次改动可能连带弄坏什么（由回归门兜底，但要先说出来） */
  readonly risk: string;
  /**
   * 未验证：**这套自动检查证明不了什么**（2026-11-28）。
   *
   * 门说「通过」只代表它验过的那几个属性；没人被要求说出「这次绿灯没证明什么」，
   * 于是绿灯被读成「可以放心」。与 `risk` 的分工：risk 是「可能坏在哪」（有待验证的
   * 担忧），unverified 是「根本没验的维度」（验证范围的边界）—— 前者门兜底，后者门
   * 兜不住，只能写出来给人看。
   *
   * 由验证设置机械派生（`manifestFor`）：没留出集 / 单次采样 / 成本未定价 …
   * 手写提案可以自己写（它知道自己省了什么）。缺席 = 旧记录 / 手写提案没写；
   * 空数组 = 写了、且确认验证范围没有缺口（读侧别把两者压平）。
   */
  readonly unverified?: readonly string[] | undefined;
}
