import { fingerprint } from '../../util/hash.js';
import { rubricFingerprint } from '../judge/judge.js';
import type { EvalCase } from '../types.js';

/**
 * 用例集指纹：名字 + 任务原文 + 后续轮次 + 断言 + 分组，按名字排序后取哈希。
 *
 * **不含 `path`**：把 `evals/a.md` 改名成 `evals/01-a.md` 不该让两份报告失去可比性 ——
 * 指纹要覆盖「判定标准」，不覆盖「文件放哪」。
 *
 * 从 `evals/types.ts` 挪出来，是因为两者的演化节奏不同：那边改「一条用例有哪些字段」
 * （类型问题），这边改「哪些字段算判定标准」（判定问题）。混在一个文件里时，加字段的人
 * 必须顺手决定它要不要进指纹，而那个决定通常是**漏掉**——后果不是报错，是两份本来不可比
 * 的报告被当成可比。独立成文件后至少有位置写这句话。
 */
export function caseSetFingerprint(cases: readonly EvalCase[]): string {
  const rows = cases
    .map((c) => ({
      name: c.name,
      task: c.task,
      followUps: c.followUps ?? [],
      expect: c.expect,
      split: c.split ?? 'train',
      // 批次号进指纹：重新分期等于换了留出集，而「这批验过的东西」与之前那批不是同一把尺子。
      // 只在有值时进 —— 给每条老用例平白加一个 `phase: undefined` 会让所有既有报告
      // 立刻变成「用例集变了」（与下面 memoryKeys 同一个理由）。
      ...(c.phase !== undefined ? { phase: c.phase } : {}),
      // 只在**非空**时进指纹：给每条老用例平白加一个 `memoryKeys: []` 会让所有
      // 既有报告立刻变成「用例集变了」，那不是判定标准变了，只是我们换了个写法
      ...(c.memoryKeys !== undefined && c.memoryKeys.length > 0
        ? { memoryKeys: c.memoryKeys }
        : {}),
      // 起点也是判定标准的一部分：`seed` 与 `memorySeed` 换了，测的就不是同一个场景。
      // 不进指纹的后果是「改了前置状态」被读成「模型退步」—— 而这类改动通常只改一行，
      // 没人会想到要去查用例集指纹。同样只在有值时进（老用例不必改写）。
      ...(c.seed !== undefined && c.seed.length > 0 ? { seed: c.seed } : {}),
      ...(c.memorySeed !== undefined ? { memorySeed: c.memorySeed } : {}),
      // 评分清单同理：改一条问句就是改判定标准，而清单是**另一个文件**，
      // 不把它折进指纹的话「同一批用例集」会在清单被改后仍然显得可比
      ...(c.judgeRubric !== undefined
        ? {
            judge: rubricFingerprint(c.judgeRubric),
            judgeMin: c.judgeMin ?? 1,
            judgeGate: c.judgeGate === true,
          }
        : {}),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return fingerprint(JSON.stringify(rows));
}
