/**
 * 判据 1（影子期线上不受影响）：**整轮 RSI 期间，已发布那张表的 digest 一个字都不许变**。
 *
 * 为什么把它做成一道会抛错的守卫，而不是「相信 `?variant=` 一定生效」：那件事是
 * **服务端**的保证，harness 这边唯一能做的只有核对。而下面三种配错都会让候选落到线上
 * 那份，且都不会报错 —— 症状完全一样：通过率涨了、账本写着「已采纳」，而线上跑着一段
 * 没人验证过的正文。
 *
 *   1. 变体名不在服务端 `service.json` 的 `variants` 里（或服务 < 0.4.0）：
 *      带着 `?variant=` 的 PUT 仍被写进了已发布那份；
 *   2. 变体的 `tenants` 前缀为空/通配，所有租户都被切到候选（服务侧拒空前缀，
 *      但手工改过的配置绕得过去）；
 *   3. 有人在同一个窗口里手工改了线上那份。
 *
 * 只在这一条成立时，「影子租户」才真的是影子租户；否则它与老的单槽 staging 没有区别，
 * 而报告里读不出任何差别。
 *
 * 与判据 2（影子 digest = 候选，见 `prompt-wire.ts#assertLive`）是同一枚硬币的两面：
 * 只验 2，「线上被顺带改掉」也能满分；只验 1，「候选根本没生效」也一样能满分
 * （评测测的是旧正文，涨点是噪声）。两条一起才排除掉「静默无效」与「静默生效」。
 *
 * 钉住在线上的时点必须在**第一次写之前**（`RemoteStager` 在预检与 stage 起手各钉一次，
 * 幂等）。否则一轮开跑前线上就已经是候选时，这一条会把「本来就那样」读成「全程未变」。
 */

import { HarnessError } from '../../errors.js';
import type { TableSnapshot } from './prompt-wire.js';

export type { TableSnapshot } from './prompt-wire.js';

/** 读一张表的快照（`undefined` 变体 = 已发布那张） */
export type TableReader = () => Promise<TableSnapshot>;

export interface OnlineDrift {
  readonly agent: string;
  readonly before: string | undefined;
  readonly after: string | undefined;
}

/** 两张表的差集。**按并集取键**：新增/消失的 agent 与改正文同等严重 */
export function compareTables(before: TableSnapshot, after: TableSnapshot): readonly OnlineDrift[] {
  const keys = [...new Set([...before.keys(), ...after.keys()])].sort();
  const drift: OnlineDrift[] = [];
  for (const agent of keys) {
    const b = before.get(agent);
    const a = after.get(agent);
    if (b !== a) drift.push({ agent, before: b, after: a });
  }
  return drift;
}

export class PublishedGuard {
  readonly #read: TableReader;
  #pinned: TableSnapshot | undefined;

  constructor(read: TableReader) {
    this.#read = read;
  }

  /** 钉住基线。幂等 —— 预检与 stage 起手都会调，只读一次 */
  async pin(): Promise<void> {
    if (this.#pinned !== undefined) return;
    this.#pinned = await this.#read();
  }

  /** 线上与基线不一致就抛。没钉过（这一轮还没写任何东西）时无对象可比，直接返回 */
  async check(): Promise<void> {
    const before = this.#pinned;
    if (before === undefined) return;
    const drift = compareTables(before, await this.#read());
    if (drift.length > 0) throw new HarnessError('rsi.no_signal', driftMessage(drift));
  }

  /** 起手读数（人要在开跑前就看到「钉住了哪几个 digest」） */
  pinnedNote(): string | undefined {
    return this.#line('已钉住');
  }

  /** 收工核对：变了就抛，没变返回一行可打印的读数 */
  async verify(): Promise<string | undefined> {
    await this.check();
    return this.#line('全程未变');
  }

  #line(what: string): string | undefined {
    const pinned = this.#pinned;
    if (pinned === undefined || pinned.size === 0) return undefined;
    const pairs = [...pinned].map(([agent, digest]) => `${agent} ${digest ?? '（无文件提示词）'}`);
    return `线上（已发布）摘要${what}：${pairs.join(' / ')}`;
  }
}

/** 报错正文 —— 它唯一的读者是「刚看到一轮白跑了」的人，所以必须直接给出下一步 */
function driftMessage(drift: readonly OnlineDrift[]): string {
  return [
    '线上（已发布）的提示词在影子期被改动了 —— 这一轮验证的不是「线上不变、影子试候选」，',
    '结论作废（这一轮的花费也不能算数）：',
    ...drift.map((d) => `  ${d.agent}: ${d.before ?? '（无）'} → ${d.after ?? '（无）'}`),
    '变体隔离没生效。按可能性排：',
    '  1. 变体名不在服务端 service.json 的 variants 里（或服务 < 0.4.0）—— 带着 ?variant= 的',
    '     PUT 仍被写进了已发布那份；',
    '  2. 变体的 tenants 前缀为空或写成了通配，所有租户都被切到候选（服务侧拒空前缀，',
    '     但手工改过的配置文件绕得过去）；',
    '  3. 有人在同一个窗口里手工改过线上那份（PUT /admin/prompts，或直接改文件 + reload）。',
    '先不带 ?variant= 读一次 /admin/prompts，把 digest 与 service.json 对起来，再重跑 ——',
    '在它修好之前，每一轮的采纳结论都建在一段没有验证过的正文上。',
  ].join('\n');
}
