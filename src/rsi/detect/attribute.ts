import { type AgentStopReason, isSuccessStopReason } from '@migor/agentia';
import { isBrokenStopReason } from '../../evals/run/broken.js';
import { describeStruggle, struggleKinds, struggleScore } from '../../evals/run/struggle.js';
import type { EvalReport } from '../../evals/types.js';
import { fingerprint } from '../../util/hash.js';
import type { FailureKind, FailureMode, FailureSample, TargetHint } from '../types.js';

/**
 * 采集 —— 从一份评测报告里取出失败样本。
 *
 * 刻意只吃 `EvalReport` 而不去吃原始 trace 文件：报告里的用例名与断言失败文本
 * 已经是**面向失败**的投影，直接进归因；trace 留给「需要看某条具体链路」的时候
 * （`harness trace <id>`）。
 *
 * 但**资产命中必须一起取**：`CaseResult.skills` 是「这条失败该改哪个文件」的唯一
 * 数据来源，丢了它提案就只能猜第一个 agent。
 */
export function collectFailures(report: EvalReport): FailureSample[] {
  // 三种样本：断言失败的；**部分采样失败**的（`passed` 是「多数通过」，不是「没坏过」）；
  // 断言过了但 trace 里有挣扎信号的（见 evals/struggle.ts）。
  //
  // 第二种是 2026-12-02 第六个陌生工程（`examples/rsi-shadow`）压出来的：`sh04` 五次
  // 采样里有一次把「客户更正为 20 天」按成 5 天、落了 approved，用例级却因 4/5 判 `passed`，
  // 于是整条用例不进失败模式 —— RSI 连看都看不到它，连跑两轮都报「没有失败样本」。
  // 抖动的成因往往正是那句「有时生效、有时不生效」的指令，它比稳定失败更该修。
  return report.cases
    .filter((c) => !c.passed || c.failures.length > 0 || (struggleScore(c.struggle) ?? 0) > 0)
    .map((c) => {
      // 走到这里 `failures` 为空 ⇒ 这是「纯挣扎」样本，filter 已经保证它有读数。
      // 仍然显式收窄而不是 `!`：这个仓不用非空断言（`tests/architecture.test.ts` 也没有
      // 例外），而「filter 保证过」是推理、不是类型 —— 写成三元让它一眼可核对。
      const struggle = c.struggle;
      const failures =
        c.failures.length > 0
          ? c.failures
          : [`过程挣扎：${struggle === undefined ? '无读数' : describeStruggle(struggle)}`];
      return {
        case: c.name,
        // 有断言失败文本就照用（含「（1/5 次）」后缀，归因会剥掉）；只有一处没挂的纯挣扎
        // 样本才换成机械描述。不能按 `passed` 分叉 —— 那会把部分失败换成「过程挣扎」。
        failures,
        stopReason: c.stopReason,
        tokens: c.tokens,
        iterations: c.iterations,
        // 行为摘要四读数（来自 agentia runSummary）—— 归因从 1 维扩到 4 维。
        // 条件展开：字段缺席（老报告 / 无 trace）就保持缺席，别写成 0。
        ...(c.peakContextTokens !== undefined ? { peakContextTokens: c.peakContextTokens } : {}),
        ...(c.compactions !== undefined ? { compactions: c.compactions } : {}),
        ...(c.toolCalls !== undefined ? { toolCalls: c.toolCalls } : {}),
        ...(c.struggle === undefined ? {} : { struggle: c.struggle }),
        excerpt: c.excerpt,
        ...(c.traceId !== undefined ? { traceId: c.traceId } : {}),
        skills: c.skills,
        subagents: c.subagents,
        ...(c.delegations === undefined
          ? {}
          : {
              delegations: c.delegations,
              emptyDelegations: c.emptyDelegations ?? 0,
              ...(c.emptyHanded === undefined ? {} : { emptyHanded: c.emptyHanded }),
            }),
        // 谁答的 —— 提案的「主 system」候选靠它，而不是靠 assets.agents[0]
        ...(c.routedTo !== undefined ? { routedTo: c.routedTo } : {}),
        // 期望派给谁 —— not_delegated / wrong_target 的唯一判据来源；缺席就保持缺席
        ...(c.expectRoute !== undefined ? { expectRoute: c.expectRoute } : {}),
      };
    });
}

/**
 * 归因 —— 把失败样本聚成失败模式。
 *
 * **规则式而非 LLM 式**，这是刻意的：归因是 RSI 的地基，如果它本身不确定，
 * 后面所有环节都在流沙上。规则能单测、能解释、零成本，且面对「工具没调」
 * 这类失败比 LLM 判得更准（LLM 容易给出「提示词不够清晰」这种万能结论）。
 *
 * LLM 该出场的地方是**提案**（怎么改），不是归因（哪里坏了）。
 */
export function attribute(samples: readonly FailureSample[]): FailureMode[] {
  const groups = new Map<string, FailureSample[]>();
  for (const s of samples) {
    const { kind, signature } = classify(s);
    const key = `${kind}::${signature}`;
    const list = groups.get(key);
    if (list === undefined) groups.set(key, [s]);
    else list.push(s);
  }

  const modes: FailureMode[] = [];
  for (const [key, list] of groups) {
    const idx = key.indexOf('::');
    const kind = key.slice(0, idx) as FailureKind;
    const signature = key.slice(idx + 2);
    modes.push({
      id: `${kind}:${fingerprint(key)}`,
      kind,
      signature,
      count: list.length,
      cases: [...new Set(list.map((s) => s.case))].sort(),
      samples: list.slice(0, 5),
      targets: targetsOf(list, kind),
    });
  }
  // 三层排序：
  // 0. **工程故障排最后**，与失败数无关。它不产生提案（`loop.ts` 会把它摘出去），
  //    所以让它挤占「失败最多的先处理」这个位置只会把真正能修的模式往后推 ——
  //    真机上一条端点 401 崩掉整批用例时，模式表会全是 `engineering`，
  //    排在前面的「读起来最严重」，而它一个字都改不了。
  // 1. 失败最多的先处理 —— 一次改动能修好更多用例，杠杆最大；
  // 2. 平票时「结果错」优先于「过程费」。这条原则在文档与注释里一直写着
  //    （「修好结果比省 token 紧要」），但此前平票只按 id 字典序 —— 而 id 含签名哈希，
  //    `struggle:` < `unknown:` < `wrong_answer:` 恰好是字母序，于是三条过程挣扎
  //    把「世界没变」和「答案错」整个挤出 top-3（真机 2026-11-30 第二轮：b02/b01
  //    一次都没进提案）。排出来的顺序必须有语义，这是它唯一的用处。
  return modes.sort(
    (a, b) =>
      engRank(a.kind) - engRank(b.kind) ||
      b.count - a.count ||
      repairRank(a.kind) - repairRank(b.kind) ||
      a.id.localeCompare(b.id),
  );
}

/** 不是资产缺陷的那一半（见 `FailureKind` 的 `engineering`）—— 排序时整个摘到末尾 */
function engRank(kind: FailureKind): number {
  return kind === 'engineering' ? 1 : 0;
}

/**
 * 平票时的修法价值：数字小的先修。
 *
 * - 0 结果错 —— 用户看得见的坏（答错、该做没做、工具用错、工具抛错）；
 * - 1 跑不完 —— 也是坏结果，但修法落在策略上（绕圈 / 超预算 / 上下文爆 / 未收尾）；
 * - 2 过程挣扎 —— 断言**已经过了**，修它是省钱，不是修错；
 * - 3 不知道 —— 连修法都没有，排最后。
 * - 4 工程故障 —— **没有修法**，因为要修的东西不在这套资产里（见 `engineering`）。
 *   它通常被 `engRank` 提前摘到末尾，这个数只在同属工程故障的模式之间兜底。
 */
function repairRank(kind: FailureKind): number {
  switch (kind) {
    case 'wrong_answer':
    case 'omission':
    case 'empty_handed':
    case 'not_delegated':
    case 'wrong_target':
    case 'tool_misuse':
    case 'tool_error':
      return 0;
    case 'loop':
    case 'budget':
    case 'context_overflow':
    case 'stop_abnormal':
      return 1;
    case 'struggle':
      return 2;
    case 'unknown':
      return 3;
    case 'engineering':
      return 4;
  }
}

/**
 * 这个失败模式该改哪些资产 —— 按「走过它的失败用例数」降序。
 *
 * 排序里有一条额外的偏好：**同样多的用例时技能优先于 agent**。理由是精确性 ——
 * 一个被调用的技能出错，改技能正文比改整个 agent 的 system 影响面小得多，而
 * 影响面小正是 RSI 敢动的前提。
 *
 * **主 agent 刻意不在这张表里**（哪怕 `routedTo` 告诉我们是谁答的）：它几乎覆盖
 * 全部失败用例，按数量排必然第一，于是每一次提案都会去改最宽的那份提示词 ——
 * 上一条偏好就名存实亡了。它由 `targets.ts` 作为**候选表末尾**的兜底，只在前面
 * 那些目标试不出来时才轮到 —— 唯一例外是 `omission`（该做没做），那时缺的指令只能
 * 在有决策权的那份提示词里补，它被提到最前（见 `targets.ts` 文件头）。
 */
function targetsOf(samples: readonly FailureSample[], kind: FailureKind): TargetHint[] {
  // 工程故障没有候选 —— 这不是「还没找到」，而是**没有**：`run 抛出` / 端点超时
  // 指向的那几个技能只是「恰好被这条用例走过」，改它们是在给一场停电报修灯泡。
  // 空表还有一个机械作用：万一有人手工把一条工程故障塞进提案（`rsi accept --from`），
  // `pickTarget` 的兜底会落到主 agent 上，而不是按「经过次数」挑一份最无辜的正文。
  if (kind === 'engineering') return [];
  const byTarget = new Map<string, Set<string>>();
  const add = (target: string, c: string): void => {
    const set = byTarget.get(target);
    if (set === undefined) byTarget.set(target, new Set([c]));
    else set.add(c);
  };
  for (const s of samples) {
    for (const n of s.skills) add(`skill:${n}`, s.case);
    for (const n of s.subagents) add(`agent:${n}`, s.case);
  }
  const ranked = [...byTarget.entries()]
    .map(([target, cases]) => ({ target, cases: [...cases].sort() }))
    .sort(
      (a, b) =>
        b.cases.length - a.cases.length ||
        rank(a.target) - rank(b.target) ||
        a.target.localeCompare(b.target),
    );

  /*
   * 两个委派类目的候选指向**期望的那个子 agent**，而不是「走过的那些」。
   *
   * `not_delegated` 时它根本没被走过（`subagents` 里没有它），不补这一条候选表就是空的 ——
   * 而提案只能改它：改主 system 是让它更努力地自己扛。`wrong_target` 时它同样没出现在
   * `subagents` 里（被走过的是错的那个），两条都要给 —— 期望的在前（改 description
   * 让派单器认出边界），实际被派到的留在后面（它的 description 也在抢活）。
   */
  const expected =
    kind === 'not_delegated' || kind === 'wrong_target' ? samples[0]?.expectRoute : undefined;
  if (expected === undefined) return ranked;
  const target = `agent:${expected}`;
  const cases = [...new Set(samples.map((s) => s.case))].sort();
  return [{ target, cases }, ...ranked.filter((t) => t.target !== target)];
}

function rank(target: string): number {
  return target.startsWith('skill:') ? 0 : 1;
}

/** 单条样本 → (kind, 归一化签名)。归一化是为了让「同样的坏法」能落到同一个桶里 */
export function classify(s: FailureSample): { kind: FailureKind; signature: string } {
  const pats = s.failures.map(normalizeFailure);
  const joined = [...new Set(pats)].sort().join(' | ');

  let kind: FailureKind = (() => {
    /*
     * 工程故障排在最前 —— 它压过下面每一条，包括 `token 超预算` 与 `工具序列不符`。
     *
     * 理由是因果方向：`stopReason ∈ {error, threw, timeout}` 说明这次运行是**机器**
     * 中断的，那些断言失败是后果，不是原因。一条端点 401 的用例同样会「世界没变」，
     * 按后果归类就会得到一条指向某个技能的 `omission` 提案 —— 而真正要修的是端点。
     *
     * 这条判据与回归门排除崩掉的采样是**同一个** `isBrokenStopReason`：同一次失败，
     * 在门那边不计入分母，在这里不进提案池。两处用两份判据时它们会慢慢分叉，
     * 而分叉的那一侧通常更松。
     *
     * 边界：只看收尾原因，不看失败文案（见 `broken.ts` 的第一条边界）。
     */
    if (isBrokenStopReason(s.stopReason)) return 'engineering';
    if (pats.some((p) => p === 'token 超预算')) return 'budget';
    if (pats.some((p) => p === '工具序列不符')) return 'tool_misuse';
    if (pats.some((p) => p.startsWith('run 抛出'))) return 'tool_error';
    if (s.stopReason === 'max_iterations') return 'loop';
    if (!isNormalStop(s.stopReason)) return 'stop_abnormal';
    // 委派形状的三条判据，从「最具体」往下排：没委派 > 派错人 > 派了但空手。
    // 三条都要求 `expectRoute` 有值 —— 没声明期望的工程「不分派」是合法形状，
    // 把它判成故障会让每一条 omission 都被引去改某个子 agent。
    if (s.expectRoute !== undefined && s.delegations === 0) {
      // 一次都没转出去，请求被主 agent 自己接了：缺的是分工，不是措辞
      return 'not_delegated';
    }
    if (
      s.expectRoute !== undefined &&
      (s.subagents ?? []).length > 0 &&
      !(s.subagents ?? []).includes(s.expectRoute)
    ) {
      // 转出去了但落错人：派单器认得出「该转」，只是选错了对象。
      //
      // 判据是 `subagents` 而不是 `routedTo`：`routedTo` 记的是**最终作答者**，
      // 在委派工程里它恒等于主 agent（主 agent 汇总子 agent 的结论再回复）。
      // 用它判会把每一次成功的委派都写成「派错人」—— `examples/rsi-relay`
      // 实测到：tech 派对了、用例也绿了，读数仍是 `triage != tech`。
      return 'wrong_target';
    }
    // 空手委派排在 `omission` **之前**：它更具体，而且修法完全不同。一条「世界没变」
    // 的用例若是委派之后子 agent 什么也没做成的，改决策者的提示词只会让它更努力地
    // 空手 —— 病根在那个子 agent 没挂到工具
    if (
      s.delegations !== undefined &&
      s.emptyDelegations !== undefined &&
      s.emptyDelegations > 0 &&
      s.emptyDelegations >= s.delegations
    ) {
      return 'empty_handed';
    }
    // 「世界没变」比「话没说对」更硬：前者是事实（`invoices.X.status` 还是 unpaid），
    // 后者可能是格式差异。同时它有唯一的修法（在有决策权的那份提示词里补指令），
    // 所以排在 wrong_answer 之前 —— 否则一条既答歪又没落的用例会被引去改措辞。
    if (pats.some((p) => p.startsWith('外部状态没改'))) return 'omission';
    if (pats.some((p) => p.startsWith('正文缺少') || p.startsWith('正文不匹配'))) {
      return 'wrong_answer';
    }
    return 'unknown';
  })();

  // 挣扎样本：断言过了、只有机械描述的失败条目 ⇒ 它不是结果失败，是过程浪费。
  // 放在硬分类之后、四维之前：若同一条用例既有真实断言失败又有挣扎，真实失败优先
  // （修好结果比省 token 紧要），挣扎读数仍进签名档位。
  if (kind === 'unknown' && pats.length > 0 && pats.every((p) => p.startsWith('过程挣扎'))) {
    kind = 'struggle';
  }

  // 四维归因：只在「结果不对」这一类里用行为读数细分，不抢上面更硬的分类
  // （budget / 工具错 / 抛错 / 绕圈 / 非正常收尾各有明确修法，不该被读数改写）。
  // 两条证据都要求字段**有值**（缺席 = 没 trace = 不知道，绝不当 0 用）：
  // - 反复压缩（compactions >= 2）：上下文撑了又撑，典型的「上下文管理」病；
  // - 峰值上下文远超输出（> 8× 且输出过小）：大部分 token 花在喂历史，不是短答。
  // 命中即升级为 context_overflow —— 提案会据此去改上下文策略，而不是继续加措辞。
  if (
    kind === 'wrong_answer' &&
    ((s.compactions !== undefined && s.compactions >= 2) ||
      (s.peakContextTokens !== undefined &&
        s.peakContextTokens > 8 * Math.max(1, s.tokens) &&
        s.tokens < 200))
  ) {
    kind = 'context_overflow';
  }

  // 签名加行为档位：让「同样是答错，但一条 20 轮绕圈、一条 2 轮直答」分成两个模式，
  // 因为它们的提案方向不同（前者改停止/收敛，后者改结论内容）。缺席的维度不进签名，
  // 老报告与带 trace 的报告不会因「有没有读数」被拆成不同模式。
  const dims: string[] = [];
  if (s.peakContextTokens !== undefined) dims.push(`ctx≥${bucket(s.peakContextTokens)}`);
  if (s.compactions !== undefined && s.compactions > 0) dims.push(`compact${s.compactions}`);
  if (s.toolCalls !== undefined && s.toolCalls > 0) dims.push(`tools${s.toolCalls}`);
  if (s.iterations >= 5) dims.push(`iter${bucket(s.iterations)}`);
  // 工程故障不带行为档位：它是「同一种死法」聚成一桶（端点 401 / 超时），
  // 而 `tools3` 这类读数只说明「死之前恰好调了三次工具」—— 拼进签名会把同一个
  // 端点故障拆成好几条模式，看板上看起来像好几个不同的病
  const tag = kind === 'engineering' || dims.length === 0 ? '' : ` [${dims.join(' ')}]`;
  // 挣扎模式按信号**种类**聚（精确计数留在样本的 failures 里给提案器看）
  const base =
    kind === 'engineering'
      ? // 签名只写收尾原因：失败文案里带着错误消息原文（每条都不同），
        // 拼进去就让「同一台机器挂了」变成 N 条 count=1 的模式。原文仍在
        // `samples[].failures` 里，排障时读得到
        `工程故障:${s.stopReason}`
      : kind === 'struggle' && s.struggle !== undefined
        ? struggleKinds(s.struggle)
        : kind === 'empty_handed'
          ? // 点名是谁空手：候选表要指向那个子 agent，而「某个子 agent 空手」这句话
            // 在账本里必须能落到一个名字上
            `空手委派:${(s.emptyHanded ?? s.subagents).join(',') || '（未命名子 agent）'}`
          : kind === 'not_delegated'
            ? // 期望派给谁：名字进签名，账本里同一件事才能跨轮聚成一条
              `未委派:${s.expectRoute ?? '（未声明）'}`
            : kind === 'wrong_target'
              ? // 期望 → 实际：两边都写，读者一眼看出「派错给了谁」
                `错派:${s.expectRoute ?? '?'}→${s.routedTo ?? '?'}`
              : joined === ''
                ? `${s.stopReason}`
                : joined;
  return { kind, signature: base + tag };
}

/** 数量级档（1/10/100/1000…）—— 避免精确值让「同样坏法」永远聚不起来 */
function bucket(n: number): number {
  if (n <= 0) return 0;
  return 10 ** Math.floor(Math.log10(n));
}

/**
 * 把具体的断言失败文本压成模式。
 *
 * 只压「值」，不压「种类」：`正文缺少 "严重"` 与 `正文缺少 "P1"` 是同一类坏法
 * （模型没给出结论），但 `正文缺少` 与 `工具序列不符` 不能合并 —— 修法完全不同。
 */
function normalizeFailure(text: string): string {
  if (text.startsWith('token 超预算')) return 'token 超预算';
  if (text.startsWith('工具序列不符')) return '工具序列不符';
  // 「世界没变」压成「字段没改」：路径只留最后一段，于是
  // `invoices.INV-1002.status` 与 `invoices.INV-1502.status` 落进同一个桶 ——
  // 训练集与留出集里的同一形状才能聚成 count=2 的模式（单条模式很容易被
  // 「只修好一条」骗过去）。刻意**不**认「外部状态里没有」与「无法验证」：
  // 那两条是判据/环境配错（桩没写这个键、或没报快照），不是 agent 的错。
  const effect = /^外部状态 "(?:.*\.)?([^.]+)" 是 .+，期望 /.exec(text);
  if (effect !== null) return `外部状态没改:${effect[1]}`;
  if (text.startsWith('正文缺少')) return '正文缺少内容';
  if (text.startsWith('正文不匹配')) return '正文不匹配模式';
  if (text.startsWith('期望正常收尾')) return '期望正常收尾但未收尾';
  if (text.startsWith('期望非正常收尾')) return '期望非正常收尾但正常收尾';
  if (text.startsWith('run 抛出')) return 'run 抛出异常';
  return text;
}

function isNormalStop(reason: string): boolean {
  // 单源：不在 harness 里另维护一份「哪些算正常收尾」的表
  return isSuccessStopReason(reason as AgentStopReason);
}
