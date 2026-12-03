import {
  AgentApp,
  type MessageParam,
  type ModelClient,
  mapWithConcurrency,
  SystemPrompt,
} from '@migor/agentia';
import type { Asset, AssetSet } from '../../assets/types.js';
import type { HarnessConfig } from '../../config/index.js';
import { ensureEndpointEnv } from '../../run/probe/endpoint.js';
import { costOf } from '../../run/trace/cost.js';
import { blamesOf } from '../detect/blame.js';
import { type ManifestFacts, manifestFor } from '../record/manifest.js';
import type { FailureMode, LessonEntry, Proposal } from '../types.js';
import { applyEdits, parseEdits } from './edits.js';
import { menuOf } from './knob-add.js';
import type { KnobLevel } from './knobs.js';
import {
  type Audience,
  type AudienceOf,
  maxAfterChars,
  PROPOSER_SYSTEM,
  renderPrompt,
  tightenPrompt,
} from './propose-prompt.js';
import { pickTarget, proposerModel } from './propose-target.js';
import { assertSaneProposal, stripFence } from './sane-proposal.js';
import { settingFacts } from './setting-facts.js';
import { parseProposalBody, type Settings } from './settings.js';
import { SUCCESSES_PER_TARGET, type SuccessEntry } from './successes.js';
import { toolkitOf } from './toolkit.js';

/**
 * 提示词与长度上限的实现在 `propose-prompt.ts`。
 *
 * 这里 re-export 是因为它们是**对外契约的一部分**：`maxAfterChars` 是守卫与提示词
 * 共用的那个数（测试要钉住它），`renderShrink` 是简化轮那句指令（测试要断言它真的
 * 进了提示词）。换文件不该让调用方改 import。
 */
export { maxAfterChars, renderShrink } from './propose-prompt.js';

/** `settingFacts` 拆到 `setting-facts.ts`（400 行守卫），这里保持对外导入面不变 */
export { settingFacts };

/**
 * 提案 —— RSI 里唯一「需要创造力」的一步，因此也是唯一用 LLM 的一步。
 *
 * 接口在这里，实现可换：`LlmProposer` 是缺省（真让它想怎么改），
 * 测试与人工场景可以塞任意 `Proposer`（例如从 `proposals/*.json` 读人手写的补丁）。
 *
 * 三条约束写进提示词，因为它们是最常见的「模型改坏东西」的三种方式：
 * - 只改正文，不动 frontmatter（名字/工具集变了，评测结果就不可比了）；
 * - 只能在现有能力内改，不许要求新工具（新工具是 L2，首版不做）；
 * - 输出必须是**完整可替换的正文**，不是 diff —— 让模型生成 patch 的失败率远高于
 *   让它重写一遍，而全文替换的正确性可以被机器检查（非空、含原标题、长度合理）。
 */
export interface ProposeContext {
  readonly modes: readonly FailureMode[];
  readonly assets: AssetSet;
  readonly config: HarnessConfig;
  readonly client?: ModelClient | undefined;
  /** 构造者要改的主 agent 名（`targets` 为空时的回退目标） */
  readonly agent?: string | undefined;
  /** 最多给几个模式提方案（按失败数降序取前 N） */
  readonly maxModes?: number | undefined;
  /**
   * 账本里的教训（试过但没成立的方向）。缺省 / 空数组 = 没有历史可参考。
   *
   * 这是「自进化能跨轮」的关键一环：不看历史时，提案器每轮都在重置，会把
   * 上一轮刚被门否掉的改法原样再提一遍，白烧一遍评测钱。
   */
  readonly history?: readonly LessonEntry[] | undefined;
  /**
   * 取消信号。**必须**透传到 `app.run`：提案是 RSI 里唯一调模型的一步，
   * 而它可能连提三个模式（三次调用）。此前 signal 只贯通到评测与验证，
   * 提案这一步断了 —— 于是 Ctrl-C 或预算超限之后，最坏还要再烧三次调用
   * （「说停还在花钱」），恰好打在成本归因最在意的位置。
   */
  readonly signal?: AbortSignal | undefined;
  /**
   * 简化轮指令 —— 由净简化配额触发时传入，缺席 = 不是简化轮。
   *
   * 为什么是「指令」而不是「过滤」：过滤只能拒掉变胖的提案（`runCycle` 确实也这么做，
   * 那一步省的是评测钱），但模型不知道这一轮只许删，它会一次次交出"再补一段"的方案，
   * 然后被一条条拒掉 —— 一整轮下来零产出，人会读成「RSI 坏了」。把意图说进提示词，
   * 才有机会真的拿到一条可用的简化。
   */
  readonly shrink?: { readonly reason: string; readonly minReduction: number } | undefined;
  /**
   * 本轮**已经试过、不要再选**的目标。
   *
   * 由轮次编排在「首选目标被门否决」之后传入，配合 `modes` 只给一个模式，就得到
   * 「换个资产再试一次」。刻意做成排除列表而不是「强制目标」：提案器的目标排序是
   * 数据驱动的，排除法让它继续按数据往下走，而强制法要求调用方先想清楚下一个是谁
   * —— 那份知识已经在 `targets.ts` 里了，不该在调用方再写一遍。
   */
  readonly avoidTargets?: readonly string[] | undefined;
  /**
   * 「这个资产还被哪些用例用着」—— 由编排层提供（它才有 baseline 报告）。
   *
   * 不给时提示词里就不出现那一节：不知道就说不知道，别让模型拿「大概是这些」去
   * 推理 —— 它会据此删掉自己以为没人用的要求，而那句话往往正是回归门要抓的。
   */
  readonly audience?: AudienceOf | undefined;
  /**
   * 验证设置的三个事实（有无留出集 / 采样次数 / 成本是否可信）—— 只有编排层知道，
   * 提案器拿它填清单的 `unverified`（「这次绿灯证明不了什么」，见 `manifest.ts`）。
   * 缺席 = 调用方没给（老调用方 / 测试），清单里就不写这一节 —— 不猜。
   */
  readonly manifestFacts?: ManifestFacts | undefined;
  /**
   * 这一轮允许的最高结构旋钮级别（`--knobs`）。缺省 0 = 只改正文与数值策略 ——
   * 与没有这个特性时的行为逐位一致。
   *
   * 它同时决定提示词里出现哪一节：**不列出来的字段写进去就是整份拒**。
   * 所以「允许」与「告知」必须是同一个数，不能一处按 CLI、一处按资产类型各算一遍。
   */
  readonly knobLevel?: KnobLevel | undefined;
  /** 这个工程里**成立过**的改动（A3，`successes.ts`）。给全量，按目标筛在提案器里做 */
  readonly successes?: readonly SuccessEntry[] | undefined;
}

/** 提案这一步的产出与它自己的花费（两个都要，缺一个就得靠「先调再读属性」的时序约定） */
export interface ProposeResult {
  readonly proposals: readonly Proposal[];
  /**
   * 这一步花掉的钱。`usd === undefined` = 没有读数（`known=false`），
   * 不是「免费」—— 调用方据此把整次运行的成本标成不可信。
   */
  readonly cost: { readonly usd: number | undefined; readonly known: boolean };
}

export interface Proposer {
  /**
   * 一次提案调用。
   *
   * 返回 `{ proposals, cost }` 而不是「返回数组 + 事后读 `costUsd` 属性」：
   * 后者是**时序契约**（必须 propose 之后读、且实现必须每次开头重置），只写在
   * 注释里；`rounds.ts` 已经因此被迫每轮重造实例来避免两轮成本并成一条。
   * 成本与产出同一次返回，契约就只剩类型。
   */
  propose(ctx: ProposeContext): Promise<ProposeResult>;
}

export class LlmProposer implements Proposer {
  private spentUsd = 0;
  private known = true;

  constructor(
    private readonly config: HarnessConfig,
    private readonly opts: {
      model?: string;
      maxModes?: number;
      /**
       * 同时最多问几个模式（缺省 3）。
       *
       * 每个模式一次模型调用，彼此**完全独立**：目标、失败证据、audience 都按模式
       * 各算一份，没有一处共享状态 —— 串行跑只是把三次互不依赖的网络往返排成一队。
       * 真机读数（`rsi-shadow`，三个模式）：串行 41s → 并行 15s。
       *
       * 缺省 3 而不是「不限」：一轮的模式数上限本来就是 3（`maxModes`），再高的
       * 并发没有收益，只把瞬时 RPM 顶上去 —— 而 RPM 打满的代价是**降级重试**，
       * 那比串行还慢。设 1 可以逐位复现旧行为（对比读数时要用）。
       */
      parallel?: number;
      /** 单条模式提不出方案时的回执（CLI 用它打印，而不是静默吞掉） */
      onSkip?: (modeId: string, reason: string) => void;
    } = {},
  ) {
    // 与 createRunner 同款：提案器在没注入 client 时自建 AgentApp（默认 client 只读
    // 环境变量），库用户直接构造它时 endpoint 段必须先生效 —— 幂等，不覆盖已有 env
    ensureEndpointEnv(config);
  }

  async propose(ctx: ProposeContext): Promise<ProposeResult> {
    const limit = this.opts.maxModes ?? ctx.maxModes ?? 3;
    const modes = ctx.modes.slice(0, limit);
    this.spentUsd = 0;
    this.known = true;
    const model = proposerModel(this.config, ctx.assets, ctx.agent, this.opts.model);
    const lessons = ctx.history ?? [];
    const successes = ctx.successes ?? [];
    const knobLevel = ctx.knobLevel ?? 0;
    // 同一个时刻给本轮所有提案当 id 前缀：`Date.now()` 在并行下会被几次调用取到同一个
    // 值，靠它区分提案就不可靠了 —— 序号必须来自**位置**，不能来自完成顺序
    const startedAt = Date.now();
    const width = Math.min(this.opts.parallel ?? 3, modes.length);
    const staged = await mapWithConcurrency<FailureMode, Proposal | null>(
      modes,
      width,
      async (mode, index): Promise<Proposal | null> => {
        // 取消在**每个**任务开头各查一次：并行下第一次查发生在派发时，第二个、第三个
        // 可能已经起飞；只有每个任务自己查，才能保证「按了停之后最多只剩已在飞的那几次」
        if (ctx.signal?.aborted === true) return null;
        // 单个模式提不出方案（模型输出 NONE 或输出不像正文）**不该让整轮崩掉**：
        // 后面还有别的失败模式等着被修，而一次崩溃会把已经花掉的评测成本一起浪费。
        try {
          const target = pickTarget(ctx, mode);
          const ask = {
            mode,
            current: target.body,
            ctx,
            model,
            lessons,
            audience: ctx.audience?.(target.key),
            // 只给**这个资产**上成立过的改动：别处的成功改法与这份正文的写法无关
            successes: successes
              .filter((s) => s.target === target.key)
              .slice(0, SUCCESSES_PER_TARGET),
          };
          let parsed = await this.ask(ask, target.asset, knobLevel);
          if (parsed === null) return null; // 模型明确说改不出
          // 超长不该一次机会都不给。真机实测（2026-11-28）：提示词里已明确写了上限，
          // 模型仍有 2/5 次写到上限的 1.2–1.8 倍 —— 直接丢弃等于白花一次调用，
          // 而它往往只差「把三段合并成一段」。给一次带着具体数字的压缩机会，
          // 机器判据不动（上限还是那个上限），只是让失败可恢复。压缩只针对正文，
          // settings 在第一次就定下来了。
          if (parsed.body.trim().length > maxAfterChars(target.body)) {
            const tighter = await this.ask({ ...ask, prev: parsed.body }, target.asset, knobLevel);
            if (tighter !== null) parsed = { ...parsed, body: tighter.body };
          }
          assertSaneProposal(
            mode,
            target.body,
            parsed.body,
            target.key,
            // 病根与目标选择同源：两处各算一次会分叉，而分叉的那一次通常更松
            blamesOf(mode.samples, ctx.assets)[0],
          );

          return {
            id: `p-${startedAt}-${index}`,
            modeId: mode.id,
            kind: mode.kind,
            rationale: `${mode.signature}（${mode.count} 例：${mode.cases.join(', ')}）；目标 ${target.key}（${target.why}）`,
            // 清单在调模型之后、跑验证之前生成 —— 假设不能由验证结果倒推
            manifest: manifestFor(mode, target.key, ctx.manifestFacts),
            patch: {
              target: target.key,
              before: target.body,
              after: parsed.body,
              ...(Object.keys(parsed.settings).length > 0 ? { settings: parsed.settings } : {}),
            },
            // 声明随提案一起走：跑完之后要核对「说会变的菜单真的变了」
            ...(parsed.expectMenuChange === true ? { expectMenuChange: true } : {}),
            layer: 'L1',
          };
        } catch (e) {
          // 回执会在**完成顺序**上打印（并行下与模式顺序无关）。这是刻意的：它是
          // 一条诊断，不是一个报告字段 —— 顺序不可依赖，但「哪一条失败、为什么」齐全
          this.opts.onSkip?.(mode.id, e instanceof Error ? e.message : String(e));
          return null;
        }
      },
    );
    return {
      // `mapWithConcurrency` 按**位置**写回结果，所以这里的顺序与 `modes` 一致 ——
      // 候选验证是按这个顺序挑第一个的（`verify-candidates` 串行 `consider`），
      // 让它取决于「哪个模式先返回」等于让网络抖动决定优先验谁
      proposals: staged.filter((x): x is Proposal => x !== null),
      cost: { usd: this.known ? this.spentUsd : undefined, known: this.known },
    };
  }

  /**
   * 一次改写请求。
   *
   * `prev` 有值时不是「重来一遍」，而是让模型**看着自己上一稿**改：多一轮对话比
   * 重新发一遍原提示便宜，也更可能真的压缩（它知道要删哪几段，不用重新推理）。
   */
  private async ask(
    req: {
      mode: FailureMode;
      current: string;
      ctx: ProposeContext;
      model: string;
      lessons: readonly LessonEntry[];
      audience?: Audience | undefined;
      successes?: readonly SuccessEntry[] | undefined;
      prev?: string | undefined;
    },
    asset: Asset,
    knobLevel: KnobLevel,
  ): Promise<{
    body: string;
    settings: Settings;
    expectMenuChange?: boolean | undefined;
  } | null> {
    const { mode, current, ctx, model, lessons, prev, audience, successes } = req;
    const app = new AgentApp({
      name: 'harness-proposer',
      system: new SystemPrompt().add('role', PROPOSER_SYSTEM),
      model,
      ...(Object.keys(this.config.pricing).length > 0
        ? { priceOverrides: { ...this.config.pricing } }
        : {}),
      ...(this.config.maxCostUsd !== undefined ? { maxCostUsd: this.config.maxCostUsd } : {}),
    });
    const prompt = renderPrompt({
      mode,
      current,
      lessons,
      shrink: ctx.shrink,
      audience,
      ...(successes !== undefined && successes.length > 0 ? { successes } : {}),
      // 工具边界是**事实**，不是建议：先前它只被一句「不许假设有新工具」约束着，
      // 于是模型会写出这个工程里根本不存在的工具名（2026-11-30 真机）
      toolkit: toolkitOf(ctx.assets, asset),
      settings: settingFacts(asset, knobLevel, menuOf(ctx.assets)),
      knobLevel,
      // 病根只在「这份正文就是病根所在」时由提示词自己决定渲不渲染（见 renderBlame）；
      // 定位不到时是 `undefined` —— `PromptFacts.blame` 收这个值，不需要展开
      blame: blamesOf(mode.samples, ctx.assets)[0],
    });
    const messages: MessageParam[] =
      prev === undefined
        ? [{ role: 'user', content: prompt }]
        : [
            { role: 'user', content: prompt },
            { role: 'assistant', content: prev },
            { role: 'user', content: tightenPrompt(current, prev) },
          ];
    const { result } = await app.run(messages, {
      ...(ctx.client !== undefined ? { client: ctx.client } : {}),
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    });
    const c = costOf(result.trace);
    if (c === undefined) this.known = false;
    else this.spentUsd += c;
    const text = result.finalText.trim();
    if (text === 'NONE' || text === '') return null;
    // 最小编辑（A1）：提案可以直接交 `{"edits":[{find,replace}]}`，在这里折算成新正文。
    // 落盘形状不变（`AssetPatch.before/after` 仍是全文），所以验证/采纳/回滚/账本
    // 一个字都不用改 —— 这一层只回答「怎么从 before 得到 after」。
    // 折算失败（定位不唯一、找不到、自相矛盾）**不退回正文**：那会把一条坏补丁
    // 静默当成一条坏改写，错误信息指错方向
    const edits = parseEdits(stripFence(text));
    if (edits !== undefined) {
      return {
        body: applyEdits(current, edits, `proposal:${asset.name} (${mode.id})`),
        settings: {},
      };
    }
    // 提案可带白名单 frontmatter 头（改策略）—— 在这里拆出 settings 与正文，
    // 非白名单字段会整份拒。机器校验在 parseProposalBody，提示词约束在 PROPOSER_SYSTEM。
    const parsed = parseProposalBody(
      stripFence(text),
      asset,
      `proposal:${asset.name} (${mode.id})`,
      knobLevel,
      // 能力清单：`tools` / `businessTools` 现在可以**加**，但只能加这里出现的名字
      menuOf(ctx.assets),
    );
    return {
      body: parsed.body,
      settings: parsed.settings,
      ...(parsed.expectMenuChange !== undefined
        ? { expectMenuChange: parsed.expectMenuChange }
        : {}),
    };
  }
}
