import { readFileSync } from 'node:fs';
import { type Span, TOOL_INPUT_EVENT, type Trace } from '@migor/agentia';

/**
 * 从 trace 读「这次跑实际用了哪些能力」。
 *
 * 技能与子 agent 的判定方式**不对称**，这是如实反映上游模型而不是我们的选择：
 *
 * - 子 agent 的 capability span 带 `attributes.subagent`（`subagentToTool` 写的）；
 * - 技能的 capability span **不带** `attributes.skill` —— `runCapabilityLoop` 只
 *   `begin('capability', name)`，那个属性是 `@Skill` 装饰器路径写的，harness 走的是
 *   子循环原语。所以技能只能靠**名字集合**判定。
 *
 * 靠名字判定要求「工具名跨 kind 唯一」，而那条约束已经在 `discoverAssets` 里强制
 * （技能与 agent 会进同一张模型工具表，撞名本来就该报错）。所以这里不做二次校验。
 */
export interface CapabilityHits {
  /** 按发生顺序，可能有重复（同一技能被调两次就是两条） */
  readonly skills: readonly string[];
  readonly subagents: readonly string[];
}

export function capabilityHits(trace: Trace, skillNames: ReadonlySet<string>): CapabilityHits {
  const spans: Span[] = [...trace.spans].sort((a, b) => a.startedAt - b.startedAt);
  const skills: string[] = [];
  const subagents: string[] = [];
  for (const s of spans) {
    if (s.kind !== 'capability') continue;
    if (s.attributes.subagent !== undefined) {
      subagents.push(s.name);
      continue;
    }
    if (skillNames.has(s.name)) skills.push(s.name);
  }
  return { skills, subagents };
}

/** 去重且保持首次出现顺序 —— 报告里要的是「用过哪些」，不是「用了几次」 */
export function distinct(names: readonly string[]): string[] {
  return [...new Set(names)];
}

/**
 * 读 `traces.jsonl`。唯一的 trace 文件解析实现 —— CLI 展示、harvest、evidence 语料共用。
 *
 * 半行只跳过并计数：进程被杀时可能留下半截 JSON，让整条命令失败只会妨碍取证。
 */
export interface TraceLine {
  readonly trace: Trace;
  /** 与 trace 严格配对的原始行（evidence 的 raw/ 就存它） */
  readonly line: string;
}

export function readTraceLines(
  path: string,
  tail?: number,
): { traces: Trace[]; entries: TraceLine[]; bad: number; lines: readonly string[] } {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    // 「文件不存在」有两种常见成因，而默认的那种**不是**「没跑过」：trace 默认不落盘
    // （每次留一份会让 .workspace 涨得很快），所以跑过十次 eval 的工程照样可以没有这个
    // 文件，而报告里的 `traceId` 一直填着。说成「还没跑过任何任务」会把人引向
    // 「是不是评测没跑成功」—— 真正要做的是加 `--keep-traces` 重跑一次。
    throw new Error(
      `读不到 ${path} —— 这个工程还没落过 trace。trace 默认不留：跑 eval 时加 --keep-traces 才有（路径不对也会走到这里）`,
    );
  }
  const all = text.split('\n').filter((l) => l.trim() !== '');
  const lines = tail !== undefined && tail > 0 ? all.slice(-tail) : all;
  const traces: Trace[] = [];
  const entries: TraceLine[] = [];
  let bad = 0;
  for (const line of lines) {
    try {
      const trace = JSON.parse(line) as Trace;
      traces.push(trace);
      // 必须在同一次循环里配对：两条数组分别 push 会让坏行之后的所有 raw 存错内容
      entries.push({ trace, line });
    } catch {
      bad++;
    }
  }
  return { traces, entries, bad, lines };
}

/**
 * 委派读数 —— 「结构优化」这件事的第一组可观测事实。
 *
 * 0.8.0 修的那个 bug（子 agent 拿不到工具桩 ⇒ 委派永远空手 ⇒ 结构被优化掉）在今天
 * 的报告里**完全不可见**：`subagents` 只是名字集合，它说「委派发生过」，说不出
 * 「委派过去之后干了什么」。于是 RSI 的第一类结构故障只能靠人读 trace 才发现。
 *
 * 三个读数的定义都刻意贴着 trace 的事实，不做推断：
 * - `delegations`：带 `attributes.subagent` 的 capability span 条数；
 * - `emptyDelegations`：其中**子孙 llm.turn span 里一条 tool.input 事件都没有**的条数 ——
 *   工具不建 span（见 agentia 的 `SpanKind` 注释），所以「子 agent 用过工具」只能这样判；
 * - `delegationDepth`：委派链的最大层数（A→B→C 是 3；同一层两次委派仍是 2）。
 *
 * `emptyHanded` 带上子 agent 名字：只说「有 1 次空手」时，人还得自己去 trace 里找是谁。
 */
export interface DelegationStats {
  readonly delegations: number;
  readonly emptyDelegations: number;
  readonly depth: number;
  readonly emptyHanded: readonly string[];
}

export function delegationStats(trace: Trace): DelegationStats {
  const spans: Span[] = [...trace.spans].sort((a, b) => a.startedAt - b.startedAt);
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  /** 这个 span 的祖先链（不含自己）—— 手写 trace 的父引用可能悬空，逐级兜底 */
  const ancestors = (span: Span): Span[] => {
    const out: Span[] = [];
    const seen = new Set<string>();
    let cur = span.parentSpanId === null ? undefined : byId.get(span.parentSpanId);
    while (cur !== undefined && !seen.has(cur.spanId)) {
      seen.add(cur.spanId);
      out.push(cur);
      cur = cur.parentSpanId === null ? undefined : byId.get(cur.parentSpanId);
    }
    return out;
  };
  const isDelegation = (s: Span): boolean =>
    s.kind === 'capability' && s.attributes.subagent !== undefined;

  let delegations = 0;
  let emptyDelegations = 0;
  let depth = 0;
  const emptyHanded: string[] = [];
  for (const span of spans) {
    if (!isDelegation(span)) continue;
    delegations += 1;
    const chain = ancestors(span);
    depth = Math.max(depth, chain.filter(isDelegation).length + 1);
    // 「空手」= 这次委派下面没有任何一次带工具入参的模型往返。
    // 注意 span 的父子关系：子孙判据靠祖先链反查，因为 Span 不带 children
    const usedTools = spans.some(
      (s) =>
        s.kind === 'llm.turn' &&
        s.events.some((e) => e.name === TOOL_INPUT_EVENT) &&
        (s.spanId === span.spanId || ancestors(s).some((a) => a.spanId === span.spanId)),
    );
    if (!usedTools) {
      emptyDelegations += 1;
      emptyHanded.push(
        typeof span.attributes.subagent === 'string' ? span.attributes.subagent : span.name,
      );
    }
  }
  return {
    delegations,
    emptyDelegations,
    depth,
    emptyHanded: [...new Set(emptyHanded)],
  };
}
