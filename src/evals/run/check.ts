import type { RunOutcome } from '../../run/runner.js';
import { toolInvocations } from '../../run/trace/tool-events.js';
import type { EffectReading, EvalCase } from '../types.js';

/**
 * 断言引擎 —— 用例的判定标准，**纯函数**：给一个用例与一次运行结果，返回失败原因列表。
 *
 * 从 `run.ts` 抽出来的理由不是行数，是**变化原因不同**：`run.ts` 管「跑」，这里管
 * 「算不算过」。加一类断言不该碰到超时、重试、并发、成本折算这些执行细节；反过来，
 * 改执行语义也不该有机会顺手改判定（那正是 RSI 最怕的一类静默漂移）。
 *
 * 全部是规则式判定，没有一条依赖模型 —— 裁判不确定，RSI 就会把随机波动当进步。
 */
export function check(
  c: EvalCase,
  out: RunOutcome,
  /**
   * 运行结束时的工具桩世界（`runner.snapshotWorld()`）。缺席 = 这个 runner 报不出
   * 外部状态（远程），此时声明了 `expect_effects` 的用例**报失败**而不是通过 ——
   * 「验不了」与「验过、是对的」在业务验收里不是一回事。
   */
  world?: Readonly<Record<string, unknown>> | undefined,
): string[] {
  const f: string[] = [];
  // 只在这一轮真的需要过程类断言时才扫 trace —— 多数用例只看文本
  const needsTools =
    c.expect.tools !== undefined ||
    c.expect.toolCounts !== undefined ||
    (c.expect.toolArgs?.length ?? 0) > 0;
  // 远程交回明细时以它为准。**不能反推**：远程的 trace 是合成的（只有 traceId 与
  // usage，没有 span、没有事件），在它上面扫工具事件恒定得到 0 条 —— 那是「这一侧
  // 读不到」，不是「一次都没调」。把前者写成后者，会让「答案对但过程脏」全成满分。
  const reported = out.invocations;
  const remoteBlind = needsTools && reported === undefined && out.behavior !== undefined;
  const invocations = reported ?? (needsTools ? toolInvocations(out.trace) : []);
  if (c.expect.stop !== undefined) {
    // 写了 `expect_stop` 就按词表判，`ok` 不参与（加载期已保证两者不同时出现）。
    // 这是「挂起能不能测」的关键：HITL 用例期望 `suspended`，而它天然 `ok: false`，
    // 走下面那条布尔判定的话这一条会先被判死 —— 于是没人写这类用例，
    // 整个非终态面就成了评测盲区。
    if (!c.expect.stop.includes(out.stopReason)) {
      const turnHint =
        out.failedTurn === undefined ? '' : `（第 ${out.failedTurn} 轮起已中止，后续轮次未跑）`;
      f.push(`收尾原因不符：期望 ${c.expect.stop.join(' / ')}，实际 ${out.stopReason}${turnHint}`);
    }
  } else {
    const wantOk = c.expect.ok ?? true;
    if (wantOk && !out.ok) {
      f.push(
        out.failedTurn === undefined
          ? `期望正常收尾，实际 stopReason=${out.stopReason}`
          : `第 ${out.failedTurn} 轮非正常收尾（stopReason=${out.stopReason}），后续轮次已中止`,
      );
    }
    if (!wantOk && out.ok) {
      f.push('期望非正常收尾，实际正常收尾');
    }
  }
  for (const s of c.expect.contains ?? []) {
    if (!out.text.includes(s)) f.push(`正文缺少 "${s}"`);
  }
  for (const s of c.expect.notContains ?? []) {
    if (out.text.includes(s)) f.push(`正文不该出现 "${s}"`);
  }
  if (c.expect.matches !== undefined) {
    // 正则在加载期已经校验过一次（`load.ts` 的坏正则当场退出 2），这里不再兜
    const re = new RegExp(c.expect.matches);
    if (!re.test(out.text)) f.push(`正文不匹配 /${c.expect.matches}/`);
  }
  for (const m of c.expect.notMatches ?? []) {
    // 加载期已编译过，这里直接造 —— 判定路径上不再有「坏正则」这条分支
    if (new RegExp(m).test(out.text)) f.push(`正文不该匹配 /${m}/`);
  }
  if (remoteBlind) {
    // 与 `effects` 的「验不了」同一类：读数整个缺席时说清是服务端没报，而不是
    // 编一个「实际（无调用）」—— 那句会让人去查 agent，而该查的是服务端版本。
    f.push(
      '工具读数无法验证：远端没报 toolInvocations（服务端需 ≥ 0.2.2）' +
        '—— 远程的 trace 是合成的，本地扫不出调用',
    );
  } else if (c.expect.tools !== undefined && c.expect.tools.length > 0) {
    const seq = invocations.map((i) => i.tool);
    if (!isSubsequence(c.expect.tools, seq)) {
      f.push(
        `工具序列不符：期望 ${c.expect.tools.join(' → ')}，实际 ${seq.join(' → ') || '（无调用）'}`,
      );
    }
  }
  if (!remoteBlind && c.expect.toolCounts !== undefined) {
    const actual = countTools(invocations);
    for (const [tool, want] of Object.entries(c.expect.toolCounts)) {
      const got = actual.get(tool) ?? 0;
      if (got !== want) f.push(`工具 "${tool}" 调用 ${got} 次，期望恰好 ${want} 次`);
    }
  }
  if (!remoteBlind) {
    for (const a of c.expect.toolArgs ?? []) {
      const hit = invocations.some((i) => i.tool === a.tool && i.input.includes(a.substring));
      if (!hit) {
        f.push(`工具 "${a.tool}" 的入参里没有 "${a.substring}"`);
      }
    }
  }
  for (const s of c.expect.skills ?? []) {
    if (!out.skills.includes(s)) {
      f.push(`没有命中技能 "${s}"（实际：${out.skills.join(', ') || '无'}）`);
    }
  }
  if (c.expect.maxTokens !== undefined && out.tokens > c.expect.maxTokens) {
    f.push(`token 超预算：${out.tokens} > ${c.expect.maxTokens}`);
  }
  if (c.expect.maxIterations !== undefined && out.iterations > c.expect.maxIterations) {
    f.push(`轮数超预算：${out.iterations} > ${c.expect.maxIterations}`);
  }
  // SLA 是硬指标：慢了就是慢了，不该只是一个更大的数字
  if (c.expect.maxDurationMs !== undefined && out.durationMs > c.expect.maxDurationMs) {
    f.push(`耗时超预算：${out.durationMs}ms > ${c.expect.maxDurationMs}ms`);
  }
  for (const e of c.expect.effects ?? []) {
    if (world === undefined) {
      f.push(
        `外部状态「${e.path}」无法验证：这次运行没有报回世界快照` +
          '（远程模式下服务需在 A2A metadata 里带 world，见 --remote-world）',
      );
      continue;
    }
    const got = readPath(world, e.path);
    if (got === undefined) {
      f.push(`外部状态里没有 "${e.path}"（工具桩没写过这个键，或 seed 里也没给）`);
      continue;
    }
    // 严格相等：`1` 与 `"1"` 不是同一个值。样板值在加载期就按字面量解析过了
    // （见 util/kv.ts），所以这里不需要再做宽容比较
    if (!Object.is(got, e.value)) {
      f.push(`外部状态 "${e.path}" 是 ${show(got)}，期望 ${show(e.value)}`);
    }
  }
  return f;
}

/**
 * 把副作用断言读成一份**可回看的**记录。
 *
 * 与 `check` 分开是因为它们的消费者不同：`check` 产失败原因（给门），这里产读数
 * （给人看）。只判不记的后果是——一条 `expect_effects` 通过时，报告里什么都看不到，
 * 于是没人能确认「它到底验了什么」，而这类断言一旦写错（路径对但值永远相等）就会
 * 变成一条永远通过的死用例。
 */
export function effectReadings(
  c: EvalCase,
  world: Readonly<Record<string, unknown>> | undefined,
): EffectReading[] {
  const out: EffectReading[] = [];
  for (const e of c.expect.effects ?? []) {
    if (world === undefined) {
      out.push({ path: e.path, expected: e.value });
      continue;
    }
    const actual = readPath(world, e.path);
    out.push(
      actual === undefined
        ? { path: e.path, expected: e.value }
        : { path: e.path, expected: e.value, actual },
    );
  }
  return out;
}

/** 按点分路径读快照；中途遇到非对象就当「没有这个键」 */
function readPath(root: Readonly<Record<string, unknown>>, path: string): unknown {
  let cur: unknown = root;
  for (const seg of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[seg];
    if (cur === undefined) return undefined;
  }
  return cur;
}

function show(v: unknown): string {
  return typeof v === 'string' ? `"${v}"` : JSON.stringify(v);
}

function countTools(invocations: readonly { tool: string }[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const i of invocations) out.set(i.tool, (out.get(i.tool) ?? 0) + 1);
  return out;
}

/** 子序列匹配：允许中间夹别的调用（「先查再改」不该被无关调用判失败） */
function isSubsequence(need: readonly string[], seq: readonly string[]): boolean {
  let i = 0;
  for (const s of seq) {
    if (need[i] === s) i++;
    if (i === need.length) return true;
  }
  return i === need.length;
}
