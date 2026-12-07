/**
 * 探针运行器 —— 把语料喂进**真实的判定链**，逐条核对结论。
 *
 * 与单测的分工：单测可以对着函数造形状（想测哪条分支就造哪条），探针不能 ——
 * 它只给「两份报告」，剩下的（分母口径、路由分片、显著性与可检出下限、成本口径、
 * 简化轮口子）全部由实现自己走。所以探针失败意味着**用户看到的那条结论会变**，
 * 而不只是某个函数的行为变了。
 *
 * 三条刻意的选择：
 *
 * 1. **`gate` 现算，不预置**。语料里没有 `GateResult` 字段，就是这个原因：
 *    预置一份「门说 ok」的输入，等于把「门怎么算」这件事从探针的覆盖范围里删掉。
 * 2. **结论只有两种**（采纳 / 拒绝），不比对 `code`。`code` 是实现细节（今天有
 *    `pass_rate_dropped_not_significant`，明天可能拆成两条），而「这条提案会不会
 *    落盘」是唯一有后果的读数。措辞用 `reasonHas` 复核 —— 它是给人看的唯一线索。
 * 3. **失败不抛异常，逐条返回**。一次跑完看全部，比撞上第一条就中断有用得多：
 *    判定链的改动往往是「一条翻红、三条连带」。
 */

import { gate } from '../../evals/gate/gate.js';
import type { VerifyOutcome } from '../types.js';
import { whyNotWorthAccepting } from '../verify/verify.js';
import { PROBE_CORPUS, type Probe, proposalOf } from './corpus.js';

export interface ProbeRow {
  readonly id: string;
  readonly why: string;
  readonly expect: Probe['expect'];
  /** 实际结论。`undefined` = 判定链抛了异常（那就连结论都没有，比错更严重） */
  readonly got: 'accept' | 'reject' | undefined;
  readonly ok: boolean;
  /** 判定给的理由（拒绝原因，或"值得采纳"时的门结论）—— 夹到一行可读的长度 */
  readonly reason: string;
}

export interface ProbeReport {
  readonly rows: readonly ProbeRow[];
  readonly failed: number;
}

/** 跑一遍语料。`probes` 只为单测能注入更小的集合，正常调用不传 */
export function runProbes(probes: readonly Probe[] = PROBE_CORPUS): ProbeReport {
  const rows = probes.map(runOne);
  return { rows, failed: rows.filter((r) => !r.ok).length };
}

function runOne(probe: Probe): ProbeRow {
  const base = {
    id: probe.id,
    why: probe.why,
    expect: probe.expect,
  };
  let outcome: VerifyOutcome;
  let why: string | undefined;
  try {
    const gateResult = gate(probe.baseline, probe.candidate);
    outcome = {
      proposal: proposalOf(probe.body),
      baseline: probe.baseline,
      candidate: probe.candidate,
      gate: gateResult,
      ...(probe.holdout === undefined
        ? {}
        : {
            holdout: {
              baseline: probe.holdout.baseline,
              candidate: probe.holdout.candidate,
              gate: gate(probe.holdout.baseline, probe.holdout.candidate),
            },
          }),
    };
    why = whyNotWorthAccepting(outcome, probe.options ?? {});
  } catch (err) {
    // 抛异常 = 连「能不能采纳」都答不出来。在真机上这是一轮白跑（钱花了、
    // 结论没有），所以它和「结论错了」一样算失败，但原因要分开写
    return {
      ...base,
      got: undefined,
      ok: false,
      reason: `判定链抛异常：${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const got = why === undefined ? 'accept' : 'reject';
  const reason = why ?? outcome.gate.reason;
  const ok =
    got === probe.expect && (probe.reasonHas === undefined || reason.includes(probe.reasonHas));
  return { ...base, got, ok, reason: oneLine(reason) };
}

/** 理由常常是多句拼起来的（门理由 + 附注）—— 压成一行，CLI 才不会串行 */
function oneLine(s: string): string {
  const flat = s.replace(/\s*\n\s*/g, ' ').trim();
  return flat.length <= 160 ? flat : `${flat.slice(0, 157)}...`;
}
