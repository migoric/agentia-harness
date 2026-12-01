import type { RunOutcome } from './runner.js';

/**
 * 评测要的「跑一条用例」的最小接口。
 *
 * 抽它的唯一理由是 `runSuite` 不该把「怎么跑」写死成本地装配：把同一个用例集评在
 * **远程服务**上（`harness eval --remote`）时，断言、报告结构、回归门都该原样复用，
 * 只有「谁来跑」变了。做不到这一点，跨服务评测就必然长成第二套判据 —— 而两套判据
 * 一旦分歧，「评测说坏了、服务说没事」就成了新的排查入口。
 *
 * 刻意窄：只有 `run` 与（可选的）`runTurns`，加上报告需要的两个事实（agent 标识、
 * 生效模型）。本地 `Runner` 天然满足它，不需要适配层。
 */
export interface CaseRunner {
  /** 报告里 `agent` 字段的来源：`name@version` */
  readonly agent: { readonly name: string; readonly version: number };
  /**
   * 实际生效的模型。报告用它判「两轮跑分可比吗」—— 缺席时如实写 `unknown`，
   * 而不是填一个本地配置里的模型名（那会让「远程换了模型」看不出来）。
   */
  readonly model?: string | undefined;
  /**
   * 装配签名（本地 runner 有；远程缺席）。
   *
   * 缺席的语义与 `model` 同一条纪律：**不知道**就说不知道。远程服务没有义务报
   * 它，而我们绝不能拿本地配置算一个填上去 —— 那样「远程换了菜单」永远看不出来。
   */
  readonly assembly?: { readonly hash: string; readonly names: string } | undefined;
  run(task: string, opts?: { readonly signal?: AbortSignal }): Promise<RunOutcome>;
  /**
   * 多轮。**远程实现不妨提供**：它要么正确地接会话（同一 contextId 连续发），
   * 要么明确拒绝 —— 静默按单轮跑会让多轮用例变成「只测了第一轮」，
   * 而报告里看不出任何异常。
   */
  /**
   * 这一次运行结束后，「外部世界」长什么样。
   *
   * 可选，因为远程 runner 拿不到对方的世界 —— 而缺席的语义必须如实：一条声明了
   * `expect_effects` 的用例在远程模式下**验不了**，那要报成失败，不能静默跳过。
   * 「验不了」与「验过、通过了」在业务验收里是两件完全不同的事。
   */
  snapshotWorld?(): Record<string, unknown> | undefined;
  /**
   * 这个 runner 会不会报世界快照 —— **预检**读它，`snapshotWorld()` 缺席时当作 `'none'`。
   *
   * 为什么需要一个显式能力位，而不是「有 snapshotWorld 方法就算能报」：远程 runner 一定
   * 有这个方法（它可能在某一轮真的拿到了世界），但「服务这次会不会带」是服务端配置决定
   * 的，跑之前无从探测。把猜测写在这里、让预检按它拒绝，比让一批用例跑成红、再让人
   * 去改提示词诚实得多。
   */
  readonly worldCapability?: 'reported' | 'none' | undefined;
  /**
   * 这个 runner 的「路由」是不是真实发生的（H-2）。
   *
   * 本地 runner 的路由**恒等**：`--agent` 定谁，每条用例都记那个名字。于是
   * `routeAccuracy` 是一个与资产无关的常数 —— 报告里能算出来，但它什么都没测到。
   * 远程服务（意图层派单）才是可观测的。
   *
   * 缺席 = 不知道（自定义 runner），按「不知道 ≠ 是 0」处理：不拿它否决。
   */
  readonly routeObservable?: boolean | undefined;
  runTurns?(
    turns: readonly string[],
    opts?: { readonly signal?: AbortSignal },
  ): Promise<RunOutcome>;
}
