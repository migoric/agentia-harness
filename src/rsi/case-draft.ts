import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { AgentApp, type ModelClient, resolveDefaultModel, SystemPrompt } from '@migor/agentia';
import type { AssetSet } from '../assets/types.js';
import { findAsset } from '../assets/types.js';
import type { HarnessConfig } from '../config.js';
import { HarnessError } from '../errors.js';
import { loadCaseFile, loadEvalCases } from '../evals/load.js';
import { pickTuning, runSuite, type SuiteTuning } from '../evals/run.js';
import type { EvalCase, EvalReport } from '../evals/types.js';
import { effectiveModel } from '../run/app.js';
import { costOf } from '../run/cost.js';
import { ensureEndpointEnv } from '../run/endpoint.js';
import { coveredBy } from './case-draft-cover.js';
import { draftsDir, renderDraft, writeSidecar } from './case-draft-file.js';
import { assetsBeforeFix, resolveFix } from './case-draft-fix.js';
import {
  DRAFTER_SYSTEM,
  type DraftFacts,
  parseDraft,
  renderDraftPrompt,
} from './case-draft-prompt.js';
import { draftsModel, excerptOf, isGreen, type RunReading } from './case-draft-reading.js';
import {
  assertionKindsOf,
  inferKind,
  redundancyProblem,
  shapeProblem,
} from './case-draft-shape.js';
import { atomicWrite } from './journal.js';
import { toolkitOf } from './toolkit.js';
import type { FailureKind, FailureSample, JournalEntry } from './types.js';

/**
 * 自动产生判据 —— 「从一条被修好的失败里，长出一条能区分修前修后的用例」。
 *
 * 三步，只有第一步用模型：
 * 1. **起草**：给模型看「修复前那次运行错在哪」「这次改了什么」，它交 1~4 条断言；
 * 2. **红跑**：草稿在**修复前的资产**上必须失败（起点，不是终点的镜像）；
 * 3. **绿跑**：草稿在**修复后的资产**上必须通过。
 *
 * 红/绿双跑是唯一采纳判据。理由是 `harvest` 那个坑：trace 记的是**实际行为**而非
 * 正确行为，模型照着失败 trace 起草时会写出「它当时说了 X」—— 那种断言在修复前
 * 也是绿的。绿在修复前 ⇒ 没有判别力 ⇒ 拒。
 *
 * 产物落 `evals/_drafts/`（加载器扫不到），人看一眼红/绿两行再 `promote`：
 * 分配 `phase`、转成 `split: holdout` 进下一批留出集。形态与提升见 `case-draft-file.ts`。
 */

export interface CaseDraftOptions extends SuiteTuning {
  readonly config: HarnessConfig;
  readonly assets: AssetSet;
  /** 要起草的用例名（必须存在于 `evals/`） */
  readonly cases: readonly string[];
  /** 修复的来源（journal 里的 proposalId）；缺省 = 最近一条仍生效的采纳 */
  readonly from?: string | undefined;
  readonly client?: ModelClient | undefined;
  readonly signal?: AbortSignal | undefined;
  /** 一次最多写几条断言（缺省 4；写多了红绿都更容易「碰巧」成立） */
  readonly maxAssertions?: number | undefined;
  /**
   * 这批用例来自哪个失败模式（`--mode <id>`）。缺席 = 人点名了用例。
   *
   * 它不改判定，只改两件事：起草提示词里给哪一类断言的模板（C4），以及回执里
   * 说清「这是那个模式下的几条」而不是一串互不相干的用例名。
   */
  readonly modeId?: string | undefined;
  /** 该模式的失败类目；缺席时由修复前的失败描述**规则式**推出来（见 `inferKind`） */
  readonly kind?: FailureKind | undefined;
}

export interface CaseDraftOutcome {
  readonly case: string;
  /** verified = 红绿都成立且已落盘；rejected = 不成立（含理由）；skipped = 没花模型调用 */
  readonly status: 'verified' | 'rejected' | 'skipped';
  readonly note: string;
  readonly assertions: readonly string[];
  readonly rationale?: string | undefined;
  readonly red?: RunReading | undefined;
  readonly green?: RunReading | undefined;
  readonly path?: string | undefined;
}

export interface DraftReport {
  readonly outcomes: readonly CaseDraftOutcome[];
  readonly from: string;
  readonly target: string;
  readonly cost: { readonly usd: number | undefined; readonly known: boolean };
}

// 形态与提升的实现在 `case-draft-file.ts`，起点推导在 `case-draft-fix.ts`。
// re-export 保持调用方（CLI / 测试）的导入面不变，换文件不该让它们改 import。
export {
  type DraftEntry,
  draftsDir,
  listDrafts,
  mergeAssertions,
  nextPhase,
  type PromoteResult,
  promoteDraft,
  renderDraft,
  type Sidecar,
} from './case-draft-file.js';
export { assetsBeforeFix, resolveFix } from './case-draft-fix.js';
// 读数与判定在 `case-draft-reading.ts`；形态与提升在 `case-draft-file.ts`；
// 起点推导在 `case-draft-fix.ts`。re-export 保持调用方的导入面不变。
export type { RunReading } from './case-draft-reading.js';

export async function draftCases(opts: CaseDraftOptions): Promise<DraftReport> {
  const entry = resolveFix(opts.config, opts.from);
  const preAssets = assetsBeforeFix(opts.assets, entry);
  const all = loadEvalCases(opts.config.evalsDir);
  const known = new Map(all.map((c) => [c.name, c]));
  const maxAssertions = opts.maxAssertions ?? 4;
  const outcomes: CaseDraftOutcome[] = [];
  let spentUsd = 0;
  let knownCost = true;

  for (const name of opts.cases) {
    if (opts.signal?.aborted === true) break;
    const base = known.get(name);
    if (base === undefined) {
      throw new HarnessError(
        'eval.invalid',
        `没有叫 "${name}" 的用例（现有：${[...known.keys()].join(', ')}）`,
      );
    }
    // 去重（C3）在**花钱之前**：同一场景已经有另一条用例在测时，起草出来的东西
    // 只会是重复项，而红绿双跑本身要跑两遍评测。拒它不花一分钱
    const cover = coveredBy(base, all, opts.cases);
    if (cover !== undefined) {
      outcomes.push({
        case: base.name,
        status: 'rejected',
        note: `已被 ${cover.case} 覆盖：${cover.reason}`,
        assertions: [],
      });
      continue;
    }
    const r = await draftOne({ opts, base, entry, preAssets, maxAssertions });
    if (r.costUsd !== undefined) spentUsd += r.costUsd;
    if (!r.costKnown) knownCost = false;
    outcomes.push(r.outcome);
  }
  return {
    outcomes,
    from: entry.proposalId,
    target: entry.target,
    cost: { usd: knownCost ? spentUsd : undefined, known: knownCost },
  };
}

/** 起草一条（拆出来是为了「单条失败不拖垮整批」与行数上限） */
async function draftOne(args: {
  opts: CaseDraftOptions;
  base: EvalCase;
  entry: JournalEntry;
  preAssets: AssetSet;
  maxAssertions: number;
}): Promise<{ outcome: CaseDraftOutcome; costUsd?: number; costKnown: boolean }> {
  const { opts, base, entry, preAssets } = args;
  if (base.variants !== undefined) {
    return {
      outcome: {
        case: base.name,
        status: 'skipped',
        note: '参数化用例（variants）不支持起草 —— 一条模板 × N 行数据，断言该写在模板里',
        assertions: [],
      },
      costKnown: true,
    };
  }
  // ① 修复前必红。它在修复前已经通过 ⇒ 这条用例本来就没抓住那个失败，
  //    起草出来的断言也无从判别。
  const before = await runCase(opts, preAssets, base, false);
  if (isGreen(before)) {
    return {
      outcome: {
        case: base.name,
        status: 'skipped',
        note: '这条用例在修复前就通过 —— 它没抓住那次失败，起草出的断言没有判别力',
        assertions: [],
        red: before,
      },
      costKnown: true,
    };
  }
  // 失败类目：`--mode` 给的最准（它来自归因），没给就地规则式推一次。
  // 它只影响提示词给哪一类断言模板（C4），不参与红绿判定 —— 判定永远是事实
  const kind = args.opts.kind ?? inferKind(base, before);
  // ② 起草。格式跑偏（把解释写进断言行、写了不在白名单里的键）算这一条被拒，
  //    不拖垮整批 —— 同一次运行里其它用例的起草仍然有价值
  let drafted: Awaited<ReturnType<typeof compose>>;
  try {
    drafted = await compose(opts, base, entry, before, kind);
  } catch (e) {
    return {
      outcome: {
        case: base.name,
        status: 'rejected',
        note: `起草结果不可用：${e instanceof Error ? e.message : String(e)}`,
        assertions: [],
        red: before,
      },
      costKnown: false,
    };
  }
  if (drafted === null) {
    return {
      outcome: {
        case: base.name,
        status: 'skipped',
        note: '模型说写不出有判别力的断言',
        assertions: [],
        red: before,
      },
      costKnown: true,
    };
  }
  const { assertions, rationale, costUsd, costKnown } = drafted;
  if (assertions.length > args.maxAssertions) {
    return {
      outcome: {
        case: base.name,
        status: 'rejected',
        note: `起草了 ${assertions.length} 条断言，超过上限 ${args.maxAssertions} —— 断言越多，红绿越可能是碰巧`,
        assertions,
        rationale,
        red: before,
      },
      ...(costUsd !== undefined ? { costUsd } : {}),
      costKnown,
    };
  }
  // ③ 去重第二段（C3）：这几条是不是已经一字不差地写在用例里了
  const redundant = redundancyProblem(assertions, base);
  if (redundant !== undefined) {
    return {
      outcome: {
        case: base.name,
        status: 'rejected',
        note: redundant,
        assertions,
        rationale,
        red: before,
      },
      ...(costUsd !== undefined ? { costUsd } : {}),
      costKnown,
    };
  }
  // ④ 判据形状（C4）：omission 的正确判据是状态断言，全 contains 等于没测它
  const shape = assertionKindsOf(assertions);
  const wrongShape = shapeProblem(kind, assertions);
  if (wrongShape !== undefined) {
    return {
      outcome: {
        case: base.name,
        status: 'rejected',
        note: wrongShape,
        assertions,
        rationale,
        red: before,
      },
      ...(costUsd !== undefined ? { costUsd } : {}),
      costKnown,
    };
  }
  // ⑤ 草稿只含**新断言**：红绿必须由新断言自己成立，不能靠原断言兜着
  const draftName = `${base.name}--strict`;
  const draftPath = join(draftsDir(opts.config), `${draftName}.md`);
  mkdirSync(draftsDir(opts.config), { recursive: true });
  atomicWrite(draftPath, renderDraft(base, assertions, { split: false }));
  const draft = loadCaseFile(draftPath);
  const red = await runCase(opts, preAssets, draft, true);
  // 绿跑跑**并集**（= 落盘的形态，H-5）：只跑新断言会验一个不会落盘的形状 ——
  // 原断言若在新资产上仍不成立，提升后的用例立刻红，而账本会把这次写成「已验证」。
  // 差别只在绿跑这一侧：红跑的判别力仍由新断言自己承担（那是刻意的）
  atomicWrite(draftPath, renderDraft(base, assertions, { split: true }));
  const union = loadCaseFile(draftPath);
  const green = await runCase(opts, opts.assets, union, true);
  const ok = !isGreen(red) && isGreen(green);
  const note = ok
    ? '红绿双跑成立：修复前失败、修复后通过（绿跑用的是并集，与落盘的形态同一份）'
    : !isGreen(red)
      ? '修复后仍然失败 —— 断言写过头了，或者这次修复没有真的解决它'
      : '修复前就通过 —— 这些断言没有判别力（很可能抄了当时的实际行为）';
  const status = ok ? 'verified' : 'rejected';
  // 被拒的草稿留回「只有新断言」的形态：人要改的是那几条，而不是并集
  if (!ok) atomicWrite(draftPath, renderDraft(base, assertions, { split: false }));
  writeSidecar(draftPath, {
    case: draftName,
    status,
    note,
    assertionKinds: shape,
    from: entry.proposalId,
    target: entry.target,
    assertions,
    rationale,
    red,
    green,
    at: new Date().toISOString(),
  });
  return {
    outcome: { case: base.name, status, note, assertions, rationale, red, green, path: draftPath },
    ...(costUsd !== undefined ? { costUsd } : {}),
    costKnown,
  };
}

/* ---------------------------------------------------------------- 起草与判定 */

async function compose(
  opts: CaseDraftOptions,
  base: EvalCase,
  entry: JournalEntry,
  red: RunReading,
  kind: FailureKind,
): Promise<{
  assertions: readonly string[];
  rationale: string;
  costUsd?: number;
  costKnown: boolean;
} | null> {
  const asset = findAsset(opts.assets, entry.target);
  if (asset === undefined) {
    throw new HarnessError('asset.missing', `找不到资产 ${entry.target}`);
  }
  const facts: DraftFacts = {
    evalCase: base,
    kind,
    redFailures: red.failures,
    redExcerpt: excerptOf(base.name, red),
    target: entry.target,
    fixBefore: entry.before,
    fixAfter: entry.after,
    toolkit: toolkitOf(opts.assets, asset).names,
  };
  const app = new AgentApp({
    name: 'harness-drafter',
    system: new SystemPrompt().add('role', DRAFTER_SYSTEM),
    model: draftsModel(opts.config, opts.assets),
    ...(Object.keys(opts.config.pricing).length > 0
      ? { priceOverrides: { ...opts.config.pricing } }
      : {}),
  });
  ensureEndpointEnv(opts.config);
  const { result } = await app.run([{ role: 'user', content: renderDraftPrompt(facts) }], {
    ...(opts.client !== undefined ? { client: opts.client } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
  });
  const c = costOf(result.trace);
  const parsed = parseDraft(result.finalText, `draft:${base.name}`);
  if (parsed === null) {
    return {
      assertions: [],
      rationale: '',
      costKnown: c !== undefined,
      ...(c !== undefined ? { costUsd: c } : {}),
    };
  }
  return {
    assertions: parsed.lines,
    rationale: parsed.rationale,
    ...(c !== undefined ? { costUsd: c } : {}),
    costKnown: c !== undefined,
  };
}

async function runCase(
  opts: CaseDraftOptions,
  assets: AssetSet,
  evalCase: EvalCase,
  extra: boolean,
): Promise<RunReading> {
  const report: EvalReport = await runSuite({
    config: opts.config,
    assets,
    only: [evalCase.name],
    // 原用例已经在 `evals/` 里了，再作为 extra 传一次会撞名（加载器会拒重复）
    ...(extra ? { extraCases: [evalCase] } : {}),
    // 与起草共用同一个 client：测试注入脚本客户端时红绿跑必须也走它，否则会退到
    // 真实端点（无 key ⇒ 每一步都 error ⇒ 红绿全失败的假结论）
    ...(opts.client !== undefined ? { client: opts.client } : {}),
    ...pickTuning(opts),
  });
  const row = report.cases.find((c) => c.name === evalCase.name);
  if (row === undefined) {
    throw new HarnessError('eval.invalid', `报告里没有 ${evalCase.name} 的结果（不该发生）`);
  }
  const samples = row.samples ?? 1;
  return {
    samples,
    passed: row.passedSamples ?? (row.passed ? 1 : 0),
    failures: row.failures,
  };
}
