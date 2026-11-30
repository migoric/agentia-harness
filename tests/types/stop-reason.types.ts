/**
 * 编译期守卫：引擎的收尾词表必须被 harness 的 `StopReason` 全覆盖。
 *
 * 为什么值得单独一个文件：`src/evals/types.ts` 把引擎的 `AgentStopReason` 原样
 * 并进 `StopReason`，所以**正常情况下**这个关系自动成立。但有人可能为了「少依赖
 * 一层」把它改成手抄的字面量联合 —— 那一刻这条守卫就开始有用：引擎下次加一个新
 * stop reason，手抄的那份不会跟上，而漏掉的成员默认落进「失败」。
 *
 * 这不是假想：引擎那边 `stop_sequence` 落地时就出现过 loop 判成功、Run 判失败，
 * 它们在 `SUCCESS_STOP_REASON` 里用「穷尽式 Record」把这类漂移钉死了；harness 这边
 * 是另一个仓，钉不住，只能在自己的编译单元里守一道。
 *
 * 文件名是 `.types.ts` 而不是 `.test.ts`：它没有运行时断言，只会被 `tsc` 读。
 */
import type { AgentStopReason } from '@migor/agentia';
import type { StopReason } from '../../src/evals/types.ts';

/**
 * `Narrow` 必须是 `Wide` 的子集。写成别名而不是函数，是为了让违反约束时
 * 报错落在**声明这一行**，而不是某个调用点。
 */
type Covered<Wide, Narrow extends Wide> = Narrow;

/** 引擎的每一种收尾原因都得能被 harness 说出来 —— 引擎加成员而这里漏 ⇒ 编译失败 */
export type _EngineStopReasonsCovered = Covered<StopReason, AgentStopReason>;
