import type { DiffEntry, Span, Trace, TraceDiff } from '@migor/agentia';
import type { GateResult } from '../../evals/gate/gate.js';
import type { CaseResult, EvalReport } from '../../evals/types.js';

/**
 * 终端渲染 —— 纯函数，不碰 IO。
 *
 * 抽出来的理由是可测：`harness trace` 的输出本身就是诊断结论的载体，如果它只能靠
 * 「人看一眼」验证，那它坏了也没人知道。这里的每个函数都对着一份现成的 Trace /
 * EvalReport 断言。
 */

export function renderTrace(trace: Trace, opts: { maxDepth?: number } = {}): string {
  const maxDepth = opts.maxDepth ?? 12;
  const children = new Map<string | null, Span[]>();
  for (const s of [...trace.spans].sort((a, b) => a.startedAt - b.startedAt)) {
    const list = children.get(s.parentSpanId);
    if (list === undefined) children.set(s.parentSpanId, [s]);
    else list.push(s);
  }

  const u = trace.totalUsage;
  const lines = [
    `trace ${trace.traceId}  ${trace.status}  ${trace.spans.length} span  ` +
      `in ${u.inputTokens} / out ${u.outputTokens} token`,
  ];

  const walk = (parent: string | null, prefix: string, depth: number): void => {
    const list = children.get(parent) ?? [];
    // 整层折叠成一行，而不是每层都印一个 `…`：截断是为了看清骨架，不是制造噪声
    if (depth > maxDepth) {
      if (list.length > 0) lines.push(`${prefix}└─ …（还有 ${list.length} 个 span）`);
      return;
    }
    list.forEach((s, i) => {
      const last = i === list.length - 1;
      lines.push(`${prefix}${last ? '└─' : '├─'} ${spanLabel(s)}`);
      const nextPrefix = `${prefix}${last ? '   ' : '│  '}`;
      for (const e of s.events) lines.push(`${nextPrefix}· ${e.name}`);
      walk(s.spanId, nextPrefix, depth + 1);
    });
  };

  // 根 span 可能是多个（正常只有一个 run）；没有根时整片平铺，不假装有层级
  const roots = children.get(null) ?? [];
  if (roots.length === 0) {
    for (const s of trace.spans) lines.push(`· ${spanLabel(s)}`);
    return lines.join('\n');
  }
  walk(null, '', 0);
  return lines.join('\n');
}

function spanLabel(s: Span): string {
  const bits: string[] = [s.kind];
  if (s.name !== '') bits.push(s.name);
  bits.push(s.status === 'error' ? 'ERROR' : 'ok');
  bits.push(s.endedAt === undefined ? '未闭合' : fmtMs(s.endedAt - s.startedAt));
  const marks = marksOf(s);
  if (marks.length > 0) bits.push(`[${marks.join(' ')}]`);
  if (s.error !== undefined) bits.push(`— ${s.error.message}`);
  return bits.join('  ');
}

function marksOf(s: Span): string[] {
  const attrs = s.attributes as Record<string, unknown>;
  const marks: string[] = [];
  if (attrs.skill !== undefined) marks.push('skill');
  if (attrs.subagent !== undefined) marks.push('subagent');
  const from = attrs['agentia.handoff.from'];
  const to = attrs['agentia.handoff.to'];
  if (typeof from === 'string' && typeof to === 'string') marks.push(`${from}→${to}`);
  return marks;
}

function fmtMs(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(2)}s`;
}

/** `undefined` = 无读数，打空串而不是 `$0.0000`（那会被读成「免费」） */
function fmtCost(usd: number | undefined): string {
  if (usd === undefined) return '';
  return usd < 0.01 ? ` $${usd.toFixed(5)}` : ` $${usd.toFixed(3)}`;
}

/**
 * 工具调用次数。**没读数就整段不印** —— 印「0 工具」等于把「这一侧算不出来」
 * 说成「一次都没调」，而这一行正是人判断「它到底有没有动手」的地方。
 * 有读数时 0 照印：跑了但没调，本身就是结论。
 */
function fmtTools(n: number | undefined): string {
  return n === undefined ? '' : `, ${n} 工具`;
}

export function renderReport(report: EvalReport): string {
  const lines: string[] = [];
  for (const c of report.cases) {
    lines.push(
      // 采样次数 >1 时把「2/3 通过」写在状态后面：它解释了为什么这条既可能是 PASS
      // 也可能看起来像噪声 —— 不写的话，同一条用例两次跑出不同结论时无从解释
      `${c.passed ? 'PASS' : 'FAIL'}${fmtSamples(c)}  ${c.name}  (${c.tokens} token${fmtCost(c.costUsd)}, ${c.iterations} 轮${fmtTools(c.toolCalls)})` +
        // 只给失败用例附上 traceId：成功用例也可以有，但打出来全是噪声
        (c.passed || c.traceId === undefined ? '' : `  trace ${c.traceId}`),
    );
    for (const f of c.failures) lines.push(`      - ${f}`);
  }
  lines.push(
    `\n${report.passed}/${report.total} 通过（${fmtRate(report)}）· ` +
      `${report.tokens} token${report.costKnown ? fmtCost(report.costUsd) : ''} · 资产 ${report.assetFingerprint}`,
  );
  /*
   * 路由单独一行，不与通过率挤在一起：两者读的是不同的失败模式。
   * 「全部通过、但所有请求都派给了同一个 agent」在通过率上看不出任何异常，
   * 而那正是意图层塌缩的形状（ADR 判据 27）。
   */
  if (report.routeAccuracy !== undefined) {
    lines.push(
      `路由：${(report.routeAccuracy * 100).toFixed(1)}%` +
        `（${report.routeCases ?? 0} 条用例声明了 route）`,
    );
  }
  /*
   * 委派单独一行，理由与路由那一行相同：它读的是**结构**，而通过率对结构的坏形状
   * 极不敏感。「委派还在、子 agent 却一次工具都没调」时通过率可能只是略降，而
   * 结构优化下一轮就会把这条委派删掉（0.8.0 的事故正是这个形状）。
   */
  if (report.delegation !== undefined && report.delegation.calls > 0) {
    const d = report.delegation;
    lines.push(
      `委派：${d.calls} 次` +
        (d.empty === 0 ? '' : `，其中 ${d.empty} 次**空手**（子 agent 一次工具都没调）`),
    );
    if (d.empty > 0) {
      lines.push(
        '注意：空手委派通常意味着那个子 agent 没挂到工具 —— 看它的 tools / businessTools 清单。' +
          '改它的提示词是无效的（它会更努力地空手）。',
      );
    }
  }
  if (!report.costKnown) {
    // 条件刻意**不是** `costUsd > 0`：模型不在价格表里时总成本恰好是 0，而那正是
    // 「这轮根本没有读数」的常态 —— 按 >0 判会让最该看到这句话的人看不到它。
    lines.push(
      '注意：有成本读数缺失的用例（模型不在价格表里 / 端点没报计量），总成本不可用于跨轮比较，' +
        '回归门会退回按 token 判。',
    );
  }
  if (report.skillHits.length > 0) {
    lines.push('命中：');
    for (const h of report.skillHits) {
      lines.push(`  ${h.target}  ${h.cases.length} 条用例（${h.cases.join(', ')}）`);
    }
  }
  return lines.join('\n');
}

/**
 * 两份报告 + 门结论。
 *
 * 刻意把 gate 的 code 也打出来（不只是 ok/否）：`case_regression` 与
 * `token_regression` 的处理方式完全不同 —— 前者要回退，后者可以商量。
 */
export function renderComparison(
  baseline: EvalReport,
  candidate: EvalReport,
  g: GateResult,
): string {
  const lines = [
    `基线  ${baseline.passed}/${baseline.total}（${fmtRate(baseline)}）· ${baseline.tokens} token${baseline.costKnown ? fmtCost(baseline.costUsd) : ''} · ${baseline.assetFingerprint}`,
    `候选  ${candidate.passed}/${candidate.total}（${fmtRate(candidate)}）· ${candidate.tokens} token${candidate.costKnown ? fmtCost(candidate.costUsd) : ''} · ${candidate.assetFingerprint}`,
    `环境  模型 ${fmtModel(baseline)} → ${fmtModel(candidate)} · ` +
      `agent ${baseline.agent} → ${candidate.agent} · ` +
      `harness ${baseline.harnessVersion ?? '未记录'} → ${candidate.harnessVersion ?? '未记录'}`,
    // 菜单与资产版本是「这次到底被测了什么」的另外两半（模型是第一半）。放在环境行下面
    // 而不是藏在明细里：通过率一掉，人第一个要排除的就是「我改的东西生效了吗」
    `菜单  ${fmtFact(baseline.menuHashes)} → ${fmtFact(candidate.menuHashes)}`,
    // 装配签名覆盖委派层：根菜单一样、装配不一样，说明改的是「某个子 agent / 技能
    // 手里有什么」—— 这种改动在只看根菜单的人眼里是「什么都没变」
    `装配  ${fmtFact(baseline.assemblyHashes)} → ${fmtFact(candidate.assemblyHashes)}`,
    `版本  ${fmtFact(baseline.promptVersions)} → ${fmtFact(candidate.promptVersions)}`,
    '',
    `门：${g.ok ? 'PASS' : 'BLOCK'} (${g.code}) —— ${g.reason}`,
  ];
  if (g.sameAssets && g.sameCaseSet !== false) {
    // 用例集不同时差异有明确来源（新/删用例），再喊「只是采样随机性」就是误导
    lines.push('注意：两次跑分的资产指纹相同 —— 差异只反映采样随机性，不能当结论。');
  }
  if (g.sameModel === false) {
    // 跨模型对比是合法实验，但阈值是按「同一个模型」的噪声水平定的
    lines.push('注意：两次跑分用的不是同一个模型 —— 通过率与成本的增减不能直接读成改动效果。');
  }
  if (!g.sameAgent) {
    lines.push('注意：两次跑分的 agent 不同（name@version 不一致）—— 比的可能不是同一个东西。');
  }
  // 菜单 / 资产版本：可比性的另外两半。与模型那条同一档 —— **只警示、不否决**：
  // 「换菜单」「换资产版本」都是合法实验，但它们必须带着读，否则通过率的变化会被
  // 全算到「提示词改得好不好」头上
  if (factDiffers(baseline.menuHashes, candidate.menuHashes)) {
    lines.push(
      '注意：两次跑分的工具菜单签名不同 —— 通过率的变化里有一部分来自「模型能看见的工具变了」，' +
        '不能整段读成提示词改动的效果。',
    );
  }
  if (
    !factDiffers(baseline.menuHashes, candidate.menuHashes) &&
    factDiffers(baseline.assemblyHashes, candidate.assemblyHashes)
  ) {
    lines.push(
      '注意：根菜单签名没变，但装配签名变了 —— 改动落在委派层（某个子 agent / 技能的工具表）。',
    );
  }
  if (factDiffers(baseline.promptVersions, candidate.promptVersions)) {
    lines.push(
      '注意：两次跑分的提示词资产版本不同 —— 差异应首先归因到这几份资产，而不是模型或采样。',
    );
  }
  if (factUnknown(baseline.menuHashes) || factUnknown(candidate.menuHashes)) {
    lines.push(
      '注意：菜单签名未记录（老报告，或有用例没留下根属性）—— 无法确认两次的工具菜单是否一致。',
    );
  }
  if (factUnknown(baseline.promptVersions) || factUnknown(candidate.promptVersions)) {
    lines.push(
      '注意：提示词资产版本未记录（老报告，或资产没写 version）—— 无法确认两次的措辞是否一致。',
    );
  }
  if (g.sameCaseSet === false) {
    if (g.onlyInBaseline.length === 0 && g.onlyInCandidate.length === 0) {
      lines.push(
        '注意：用例名相同但任务/断言被改过 —— 通过率变化反映的是判定标准变了，不是 agent 变了。',
      );
    } else {
      lines.push(
        `注意：用例集不同（仅基线有 ${g.onlyInBaseline.length} 条，仅候选有 ${g.onlyInCandidate.length} 条）—— ` +
          '通过率的分母不一样，只有同名用例可比。',
      );
    }
  } else if (g.sameCaseSet === undefined && g.onlyInBaseline.length === 0) {
    lines.push('注意：报告没记用例集指纹（老报告）—— 只能确认用例名相同，断言是否一致无从判断。');
  }
  const before = new Map(baseline.cases.map((c) => [c.name, c]));
  const after = new Map(candidate.cases.map((c) => [c.name, c]));
  const names = [...new Set([...before.keys(), ...after.keys()])].sort();
  const tag = (name: string): string => {
    const b = before.get(name)?.passed;
    const a = after.get(name)?.passed;
    if (b === true && a === false) return `- ${name}  PASS → FAIL`;
    if (b === false && a === true) return `+ ${name}  FAIL → PASS`;
    if (b === undefined) return `? ${name}  仅候选有`;
    if (a === undefined) return `? ${name}  仅基线有`;
    return `= ${name}  ${b ? 'PASS' : 'FAIL'}`;
  };
  for (const n of names) lines.push(`  ${tag(n)}`);
  return lines.join('\n');
}

/**
 * 报告里的模型集合 + 降级次数。
 *
 * 打印集合而不是单值：配了 fallback 链之后「用了哪个模型」可能不是一个名字。
 * 只在真有降级时写次数 —— 每份报告都挂个「降级 0 次」只会让人忽略这一栏。
 */
function fmtModel(r: EvalReport): string {
  const set =
    r.models !== undefined && r.models.length > 0
      ? r.models
      : r.model !== undefined
        ? [r.model]
        : [];
  if (set.length === 0) return '未记录';
  const fb =
    r.fallbackUsed !== undefined && r.fallbackUsed > 0 ? `（降级 ${r.fallbackUsed} 次）` : '';
  return set.join(' + ') + fb;
}

/**
 * 一组「可比性事实」的打字形态（菜单签名集合 / 资产版本集合）。
 *
 * 三档都必须能打出来，否则读数会被压平：`未记录` = 不知道（老报告 / 有用例没留根属性）、
 * `（无）` = **确认没有**（裸用例没挂工具、资产没写 version）、多个值 = 这批内部就不一致。
 * 把后两档都打成空串，等于把「确认没有」与「不知道」混成同一个读数 —— 门那套
 * 成本判据踩过同一个坑（`costKnown`）。
 */
function fmtFact(set: readonly string[] | undefined): string {
  if (set === undefined) return '未记录';
  if (set.length === 0) return '（无）';
  return set.length === 1 ? (set[0] ?? '') : `${set.join(' | ')}（多个）`;
}

/** 两边都**有读数**且不同 —— 只要有一边不知道，就不算「不同」（不知道 ≠ 不同）。 */
function factDiffers(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  return a.join('\u0000') !== b.join('\u0000');
}

function factUnknown(x: readonly string[] | undefined): boolean {
  return x === undefined;
}

/** span 级差异最多打这么多条 —— 再多的部分交给 `--json`，终端里刷屏等于没有输出 */
const DIFF_SPAN_LIMIT = 40;

/**
 * `harness diff` 的渲染 —— 两份 trace 差在哪。
 *
 * 与 `renderTrace` 的分工：那个回答「这次发生了什么」，这个回答「两次差在哪」。
 * 归因真正需要的是后者：`case 3 从通过变失败` 只是结论，`第 2 回合少了 search`
 * 才是能改的东西。
 *
 * 缺侧单独一行说清是「仅 A 有」还是「仅 B 有」—— 用 `undefined → undefined` 那种
 * 字段级写法表达缺侧，人会读成「两边都没值」。
 */
export function renderDiff(a: Trace, b: Trace, d: TraceDiff): string {
  const lines = [
    `A ${a.traceId}  ${a.status}  ${a.spans.length} span`,
    `B ${b.traceId}  ${b.status}  ${b.spans.length} span`,
  ];
  if (d.equal) {
    lines.push('', '无差异 —— 结构、字段与用量都一致（时序默认忽略）');
    return lines.join('\n');
  }
  if (d.summary.length > 0) {
    lines.push('', 'run 级');
    for (const e of d.summary) lines.push(`  ${e.field}  ${sided(e)}`);
  }
  if (d.spans.length > 0) {
    lines.push('', `span 级（${d.spans.length} 处）`);
    for (const s of d.spans.slice(0, DIFF_SPAN_LIMIT)) {
      lines.push(`  ${s.path}`);
      lines.push(`    ${presence(s)}`);
      for (const e of s.fields) lines.push(`    ${e.field}  ${sided(e)}`);
    }
    if (d.spans.length > DIFF_SPAN_LIMIT) {
      lines.push(`  …还有 ${d.spans.length - DIFF_SPAN_LIMIT} 处（用 --json 看全部）`);
    }
  }
  return lines.join('\n');
}

/** 缺侧的那一行 —— 说「谁没有」比说「字段为空」有用 */
function presence(s: { a: Span | undefined; b: Span | undefined }): string {
  if (s.a === undefined) return `仅 B 有：${s.b?.kind ?? '?'} ${s.b?.name ?? ''}`;
  if (s.b === undefined) return `仅 A 有：${s.a.kind} ${s.a.name}`;
  return '两侧都有，字段差异：';
}

function sided(e: DiffEntry): string {
  return `${fmtSide(e.a)} → ${fmtSide(e.b)}`;
}

function fmtSide(v: unknown): string {
  if (v === undefined) return '（无）';
  if (typeof v === 'string') return truncate(v);
  if (typeof v === 'number') return String(Math.round(v * 1000) / 1000);
  if (typeof v === 'boolean') return String(v);
  try {
    return truncate(JSON.stringify(v) ?? String(v));
  } catch {
    return String(v);
  }
}

function truncate(text: string): string {
  const MAX = 90;
  return text.length <= MAX ? text : `${text.slice(0, MAX)}…`;
}

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;

/**
 * 通过率 —— 有区间就把区间一起打出来。
 *
 * 只打点估计会让人把 88.0% → 88.0% 读成「没变化」，而两次单次采样的读数本来就
 * 分不出这一点点差异。区间在场时，「没变化」与「样本不够」是两件可以区分的事。
 */
function fmtRate(r: EvalReport): string {
  if (r.passRateLow === undefined || r.passRateHigh === undefined) return pct(r.passRate);
  return `${pct(r.passRate)}；95% 区间 ${pct(r.passRateLow)}–${pct(r.passRateHigh)}，各 ${r.samples ?? '?'} 次采样`;
}

/** 单条用例的采样读数（`(2/3)`）；没重复采样时返回空串，不改变原输出 */
function fmtSamples(c: CaseResult): string {
  if (c.samples === undefined || c.samples <= 1) return '';
  return `(${c.passedSamples ?? (c.passed ? 1 : 0)}/${c.samples})`;
}
