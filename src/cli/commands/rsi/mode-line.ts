import type { FailureMode } from '../../../rsi/types.js';

/**
 * 一个失败模式那一行回执。
 *
 * 此前这一行写的是「偏向改 X」，X 取 `m.targets[0]` —— 那是**失败用例最常经过的资产**，
 * 不是提案目标（B-2）。两者在 `omission` 下本来就分叉：候选表把主 agent 抬到第一
 * （缺的是「谁有权决定做」），而失败用例走过的是那个只被咨询过的技能。证据就在
 * `docs/rsi.md` 的「0.8.0 复跑」：09:05 那轮屏幕写 skill:escalation，提案实际改的
 * 是 agent:main —— 屏幕说一个、提案改一个，读的人会去错文件里找问题。
 *
 * 两个数都有用，所以都打，但标签必须说清它是哪个：这一行永远报「经过」，提案目标
 * 只报**这一轮真的提了的那一条**。
 *
 * 加病根定位之后又多了一种情况：候选表可能指向某个技能，而 `rootAgent` 说主 agent。
 * `aim` 因此由调用方从实际提案里取（`patch.target`），不从 `kind` 推 —— 推出来的那次
 * 一定与 `targets.ts` 分叉，而分叉的一侧通常是屏幕上那一侧。
 *
 * 单独成文件是行数守卫的结果（`main.ts` 已贴 400 行），顺带让这条纯排版规则能被单测。
 */
export function modeLine(
  m: FailureMode,
  rootAgent?: string | undefined,
  aim?: string | undefined,
): string {
  const via = m.targets[0]?.target ?? '（无资产命中）';
  const head = `  [${m.kind}] ${m.signature}  ×${m.count} → 失败用例最常经过 ${via}`;
  if (m.kind !== 'omission') return head;
  if (aim !== undefined && aim !== '') {
    // `baseline.agent` 带版本（`main@1`），`patch.target` 只有名字（`agent:main`）。
    // 直接拼会永假 —— 真机上就是这样把「改主 agent」印成「病根在别处」的。
    const bare = rootAgent?.replace(/@\d+\S*$/, '');
    const why =
      bare !== undefined && bare !== '' && aim === `agent:${bare}`
        ? '该做没做先改有决策权的那份提示词'
        : '归因指出病根在那份资产上，先改它';
    return `${head}；提案目标 ${aim}（${why}）`;
  }
  // 一条都没提出来时不替提案器许一个目标，只把规则说清
  return `${head}；没提出提案 —— 候选表首位取决于归因（有病根时为病根那份资产，否则主 agent）`;
}
