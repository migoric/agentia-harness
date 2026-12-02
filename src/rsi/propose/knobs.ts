import type { Asset, AssetKind } from '../../assets/types.js';
import { HarnessError } from '../../errors.js';
import type { EvalReport } from '../../evals/types.js';
import { addBlocked, type CapabilityMenu } from './knob-add.js';
import { toolNames } from './knob-validate.js';
import type { SettingFact } from './propose-prompt.js';

// 校验与切法搬到了 `knob-validate.ts`（本文件到 400 行上限）；re-export 保持既有导入面
export { toolNames, validateKnob } from './knob-validate.js';

/**
 * 结构旋钮 —— RSI 从「改措辞 + 拧 4 个数值」跨到「改 agent 的结构」的那一层。
 *
 * 分级不是审美，是**风险不对称**：提示词改坏了，回归门立刻红，回滚一条命令；
 * 而结构改动同时挪动菜单签名、成本基准与意图路由 —— 判据弱的时候，一次「验证通过」
 * 的结构改动会把闭环推得很远，而账本上写的是「已验证、已兑现」。
 *
 * 所以每一级都带一个**前置条件**，条件不满足就不许提（`knobBlocked`）：
 *
 * | 级别 | 放开 | 前置 |
 * |---|---|---|
 * | L1 | `description` | 有能观测到它的用例（路由用例 / 该技能真被调用过） |
 * | L2 | `tools` / `businessTools`（只许减） | 提案必须显式声明菜单会变，且基线报告有装配签名 |
 * | L3 | `model` | `--repeat ≥ 3`（n<3 分不出模型差异与采样噪声） |
 *
 * 「前置不满足就拒」而不是「照跑然后看门」：这些改动**测不出来**的时候，门会放行
 * 一份看起来没变差的报告，而真实影响要在下一批用例上才显形 —— 那时已经进了账本。
 */

/** 0 = 只改正文与数值策略（历史行为）；1/2/3 = 逐级放开结构旋钮 */
export type KnobLevel = 0 | 1 | 2 | 3;

/** 所有已知旋钮里最高的那一级 —— 校验补丁时用它（权限已在提案边界判过） */
export const MAX_KNOB_LEVEL: KnobLevel = 3;

export interface KnobSpec {
  readonly key: string;
  readonly level: 1 | 2 | 3;
  readonly kinds: readonly AssetKind[];
  /** 给提案器看的用途说明（工具会消耗它，写短） */
  readonly hint: string;
  /** frontmatter 里的写法示例 —— 只给名字不给 schema，写法必须一眼可抄 */
  readonly example: string;
}

export const KNOBS: readonly KnobSpec[] = [
  {
    key: 'description',
    level: 1,
    kinds: ['skill', 'agent'],
    hint: '模型看到的那一句描述（技能=工具描述，agent=意图路由依据）。改它等于改「什么时候该选我」。',
    example: 'description: 处理售后退款与换货的工单',
  },
  {
    key: 'tools',
    level: 2,
    kinds: ['agent'],
    hint:
      '这个 agent 挂哪些技能（`subagents` 另写，不在这里）。**可以减**（删掉一个 = 它不再出现在工具表里）；' +
      '**也可以加，但只能加工程里已存在的名字**，且要满足 L2 的四条前置。',
    example: 'tools: [repo-triage, log-search]',
  },
  {
    key: 'businessTools',
    level: 2,
    kinds: ['agent', 'skill'],
    hint:
      '这个资产能触达哪些业务工具（`tools/*.json` 的桩）。**可以减** —— 减掉的工具不再出现在它自己的' +
      '工具表里，通常用来把「角色越界」改成「该委派给谁」；**也可以加，但只能加已有的桩**，' +
      '且要满足 L2 的四条前置（典型用途：子 agent 空手委派，给它补上该有的工具）。',
    example: 'businessTools: [query_matrix, apply_grant]',
  },
  {
    key: 'model',
    level: 3,
    kinds: ['agent'],
    hint: '这个 agent 用哪个模型。换模型会换掉成本基准与能力上限，验证门槛更高。',
    example: 'model: claude-sonnet-5',
  },
];

/** `--knobs` 的解析。缺省 0：行为与没有这个特性时逐位一致 */
export function parseKnobLevel(raw: string | undefined): KnobLevel {
  if (raw === undefined) return 0;
  const v = raw.trim().toLowerCase().replace(/^l/, '');
  if (v === '0' || v === 'l0' || v === '') return 0;
  if (v === '1') return 1;
  if (v === '2') return 2;
  if (v === '3') return 3;
  throw new HarnessError(
    'config.invalid',
    `--knobs 只接受 l1 / l2 / l3（收到 "${raw}"）—— 0 就是不放开，不必写`,
  );
}

/**
 * `--require-approval` 的取值：达到这一级就**不自动落盘**，写一条待批。
 *
 * 与 `parseKnobLevel` 的差别是缺省值：那边缺省 = 0（不放开），这边缺省 = **3**
 * （换模型要人批）。两个缺省都不是随便定的 —— 一个保守到「不做」，
 * 一个保守到「要人点头」。
 */
/** 缺省人审阈值：**L3**（换模型）。理由见 `loop.ts` 与 docs/rsi.md「人审闸」一节 */
export const DEFAULT_APPROVAL_LEVEL: KnobLevel = 3;

export function parseApprovalLevel(raw: string | undefined): KnobLevel {
  if (raw === undefined) return DEFAULT_APPROVAL_LEVEL;
  const v = raw.trim().toLowerCase().replace(/^l/, '');
  if (v === '1') return 1;
  if (v === '2') return 2;
  if (v === '3') return 3;
  throw new HarnessError(
    'config.invalid',
    `--require-approval 只接受 l1 / l2 / l3（收到 "${raw}"）`,
  );
}

/** 这个键属于哪一级；不是旋钮 ⇒ undefined */
export function levelOf(key: string): 1 | 2 | 3 | undefined {
  return KNOBS.find((k) => k.key === key)?.level;
}

/** 某一级下这个资产可以改的旋钮键（按 L1→L3 顺序） */
export function knobKeys(asset: Asset, level: KnobLevel): string[] {
  return KNOBS.filter((k) => k.level <= level && k.kinds.includes(asset.kind)).map((k) => k.key);
}

/** `tools` 的规范化写法：`[a, b]`。也接受 `a, b` / 裸列表 —— 模型两种都会写 */
export function normalizeTools(raw: string): string {
  const inner = raw.trim().replace(/^\[/, '').replace(/\]$/, '');
  const names = inner
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter((s) => s !== '');
  return `[${names.join(', ')}]`;
}

/** 把一个已校验的旋钮值应用到资产（内存）—— 验证用的就是这份 patched 资产 */
export function applyKnob(asset: Asset, key: string, value: string): Asset {
  if (key === 'description') return { ...asset, description: value };
  if (key === 'tools') {
    return { ...asset, tools: toolNames(value), toolsDeclared: true } as Asset;
  }
  if (key === 'businessTools') {
    return { ...asset, businessTools: toolNames(value), businessToolsDeclared: true } as Asset;
  }
  if (key === 'model') return { ...asset, model: value };
  return asset;
}

/** 提案提示词里的「结构旋钮」一节 —— 当前值与写法 */
export function knobFacts(asset: Asset, level: KnobLevel): SettingFact[] {
  return KNOBS.filter((k) => k.level <= level && k.kinds.includes(asset.kind)).map((k) => ({
    key: k.key,
    current: currentKnob(asset, k.key),
    hint: k.hint,
  }));
}

function currentKnob(asset: Asset, key: string): string {
  if (key === 'description') {
    const d = asset.description.trim();
    return d.length > 60 ? `"${d.slice(0, 60)}…"` : `"${d}"`;
  }
  if (key === 'tools') {
    return asset.toolsDeclared ? `[${asset.tools.join(', ')}]` : '（未声明 = 挂全部技能）';
  }
  if (key === 'businessTools') {
    return asset.businessToolsDeclared
      ? `[${asset.businessTools.join(', ')}]`
      : '（未声明 = 全部业务工具）';
  }
  return asset.model ?? '（未设置）';
}

export interface KnobGateContext {
  /** `skill:name` / `agent:name` */
  readonly target: string;
  readonly asset: Asset;
  readonly baseline: EvalReport;
  /** 本轮评测的采样次数（`--repeat`） */
  readonly repeat: number;
  /** 提案是否显式声明「菜单会变」（`expect_menu_change: true`） */
  readonly expectMenuChange: boolean | undefined;
  /**
   * 已退役的技能名（`retired: true`）。
   *
   * 用来**省钱**：减一个已经退役的名字，装配前后一模一样，跑完一整轮才被判
   * 「改动没生效」。退役的引用不能拒载（消融采纳后 `tools` 里留着它是既有语义，
   * 见 `run/tools.ts`），所以把这道判断放在提案这一侧。
   */
  readonly retiredTools?: readonly string[] | undefined;
  /**
   * 「这个模型有没有单价」。缺席 = 调用方不知道（老测试夹具 / 库调用），按「不知道」
   * 放行；`false` 才是拒绝的理由。
   *
   * L3 换模型恰恰是最该按**钱**看的档位，而未定价的后果是三件静默失效：报告里没有
   * `$`、回归门的成本判据退回 token、`--max-cost` 不生效。换过去之后再发现，
   * 那一轮的钱已经花了。
   */
  readonly modelPriced?: ((model: string) => boolean) | undefined;
  /**
   * 工程里现成可用的能力清单 —— 「加」通道的第四条前置（名字必须真的存在）。
   *
   * 缺席 = 调用方不知道工程里有什么 ⇒ 加能力一律拒（`addBlocked` 会说清是这一条）。
   * 只有 `verifyProposal` 与手写提案那条路需要它；老夹具不传时行为与「只许减」一致。
   */
  readonly menu?: CapabilityMenu | undefined;
}

/**
 * 前置条件 —— 返回 `undefined` 表示可以验；否则是**拒绝理由**（要原样写进账本）。
 *
 * 全部在跑评测**之前**判：这些条件一旦不满足，跑出来的报告证明不了任何事，
 * 而那一轮的钱已经花了。
 */
export function knobBlocked(
  settings: Readonly<Record<string, string>>,
  ctx: KnobGateContext,
): string | undefined {
  for (const key of Object.keys(settings)) {
    const reason = blockedOne(key, settings[key] ?? '', ctx);
    if (reason !== undefined) return reason;
  }
  return undefined;
}

function blockedOne(key: string, value: string, ctx: KnobGateContext): string | undefined {
  if (key === 'description') return descriptionEvidence(ctx);
  if (key === 'tools' || key === 'businessTools') {
    const next = toolNames(value);
    const current = key === 'tools' ? ctx.asset.tools : ctx.asset.businessTools;
    const added = next.filter((n) => !current.includes(n));
    const removed = current.filter((n) => !next.includes(n));
    if (added.length === 0 && removed.length === 0) return `${key} 没有实际变化`;
    // 减掉的项里如果有已退役的技能，这一轮**必然**判「装配没变」—— 提前拒。
    // 只看减：加一个退役技能是另一种病（它同样不会进工具表），由 `addBlocked` 说
    if (removed.length > 0 && ctx.retiredTools !== undefined && ctx.retiredTools.length > 0) {
      const dead = removed.filter((n) => ctx.retiredTools?.includes(n));
      if (dead.length > 0) {
        return (
          `${dead.join(' / ')} 已经退役（retired: true）—— 它本来就不在工具表里，` +
          '减掉它不会改变装配，这一轮跑完只会得到「改动没生效」'
        );
      }
    }
    if (ctx.expectMenuChange !== true) {
      return (
        `改 ${key} 必须在提案 frontmatter 里显式写 expect_menu_change: true —— ` +
        '它换掉的是工具表本身，没有这句就无法区分「改动没生效」与「改动没效果」'
      );
    }
    // 这里看的是**装配签名**而不是 `menuHashes`：后者只覆盖 run 根，而这一级最常见的
    // 修复恰恰落在子 agent 上（给 `access` 减掉一个越权工具）。用根签名当门槛，
    // 「工具表真的变了吗」这个问题在委派层永远得到「没变」。
    if (ctx.baseline.assemblyHashes === undefined || ctx.baseline.assemblyHashes.length === 0) {
      return '基线报告没有装配签名（assemblyHash）—— 改工具表之后无法确认它真的变了';
    }
    // 「加」的另外两条前置（名字真的存在、该资产本轮真的走过）。签名那一条在
    // `knobUnconfirmed`：它只能跑完之后判，而这三条不满足时跑一轮的钱已经花了
    if (added.length > 0) {
      const why = addBlocked(key, added, {
        asset: ctx.asset,
        baseline: ctx.baseline,
        menu: ctx.menu,
      });
      if (why !== undefined) return why;
    }
    return undefined;
  }
  if (key === 'model') {
    if (ctx.repeat < 3) {
      return (
        `换模型必须 --repeat ≥ 3（当前 ${ctx.repeat}）—— n<3 分不出「模型差异」与` +
        '「同一模型的采样噪声」，而换模型的代价是整条成本基准失效'
      );
    }
    // 未定价 ⇒ 成本门失效，而 L3 正是按钱判的档位（见 `KnobGateContext.modelPriced`）
    if (ctx.modelPriced !== undefined && !ctx.modelPriced(value)) {
      return (
        `目标模型 "${value}" 不在价格表里 —— 换过去之后成本读数是「未知」：报告里不会出现 $、` +
        '回归门的成本判据退回 token、--max-cost 不再生效。先在 harness.config.json 的 ' +
        `pricing 里给它一个单价（{ "in": ..., "out": ... }，$/1M token）再换`
      );
    }
    return undefined;
  }
  return undefined;
}

/**
 * 描述改动的可观测性。
 *
 * agent 的 description 是**意图路由的唯一判据**：没有声明 `route` 的用例，
 * 改它之后通过率不变、路由读数也不存在 —— 门只会说「无变化」，而真实影响是
 * 下一次线上请求被派给了别人。
 *
 * 技能的 description 是**工具描述**：它被调过，才有「以后不再被调」这种可观测变化。
 */
function descriptionEvidence(ctx: KnobGateContext): string | undefined {
  if (ctx.asset.kind === 'agent') {
    // 本地 runner 的路由恒等：`--agent` 定谁，每条用例都记那个名字。于是
    // `routeAccuracy` 是一个与 description 无关的常数 —— 有 route 用例也测不到东西。
    // 「有 route 用例」这个前置条件本身是对的，但它只对**能派单的执行器**成立。
    if (ctx.baseline.routeObservable === false) {
      return (
        `改 ${ctx.target} 的 description 只影响意图路由，而这一轮是本地 runner 跑的 —— ` +
        '它的路由恒等（`--agent` 定谁就每条都记谁），routeAccuracy 是个与描述无关的常数，' +
        '改与不改都读不出差别。要验它，把同一批用例跑到**会派单的服务**上：`--remote <url>` ' +
        '（见 docs/eval-remote.md）'
      );
    }
    if ((ctx.baseline.routeCases ?? 0) > 0) return undefined;
    return (
      `改 ${ctx.target} 的 description 只影响意图路由，而这一轮没有一条用例声明 route —— ` +
      '改动的效果在报告里没有读数可查。给至少一条用例写 `route: <agent>`（并在会派单的' +
      '执行器上跑，本地 runner 的路由是恒等的）'
    );
  }
  const hit = ctx.baseline.skillHits.find((h) => h.target === ctx.target);
  if (hit !== undefined && hit.cases.length > 0) return undefined;
  return (
    `${ctx.target} 这一轮一次都没被调用 —— 改它的 description 没有可观测的变化` +
    '（先有一条用例真的会调到它）'
  );
}

/** 一轮跑完之后：声明的结构变化**真的发生了**吗 */
export function knobUnconfirmed(
  settings: Readonly<Record<string, string>>,
  baseline: EvalReport,
  candidate: EvalReport,
): string | undefined {
  const touched = Object.keys(settings).filter((k) => k === 'tools' || k === 'businessTools');
  if (touched.length === 0) return undefined;
  if (
    baseline.assemblyHashes === undefined ||
    baseline.assemblyHashes.length === 0 ||
    candidate.assemblyHashes === undefined ||
    candidate.assemblyHashes.length === 0
  ) {
    return '工具表改了，但候选报告没有装配签名 —— 无法确认它真的变了（可能整批用例都没跑起来）';
  }
  if (sameSet(baseline.assemblyHashes, candidate.assemblyHashes)) {
    return (
      `声明了菜单会变（${touched.join(' / ')}），但候选的装配签名与基线**完全相同** —— ` +
      '工具表没变，这一轮的通过率差不能归因到删掉的那一项'
    );
  }
  return undefined;
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.length === sb.length && sa.every((v, i) => v === sb[i]);
}
