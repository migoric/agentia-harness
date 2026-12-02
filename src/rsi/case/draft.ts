import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ModelClient } from '@migor/agentia';
import type { AssetSet } from '../../assets/types.js';
import type { HarnessConfig } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import { loadCaseFile, loadCaseFileExpanded, loadEvalCases } from '../../evals/case/load.js';
import type { SuiteTuning } from '../../evals/run/run.js';
import type { EvalCase } from '../../evals/types.js';
import { atomicWrite } from '../record/journal.js';
import type { FailureKind, JournalEntry } from '../types.js';
import { coveredBy } from './draft-cover.js';
import { draftsDir, renderDraft, writeSidecar } from './draft-file.js';
import { assetsBeforeFix, resolveFix } from './draft-fix.js';
import {
  type DraftBlame,
  type DraftStability,
  isGreen,
  judgeDraft,
  type RunReading,
} from './draft-reading.js';
import { compose, runCases } from './draft-run.js';
import {
  assertionKindsOf,
  dropPatchCopy,
  inferKind,
  redundancyProblem,
  shapeProblem,
  withEffectFallback,
} from './draft-shape.js';
import { placeholderize, rowSpecificProblem, variantFacts } from './draft-variants.js';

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
 * 分配 `phase`、转成 `split: holdout` 进下一批留出集。形态与提升见 `case/draft-file.ts`。
 */

export interface CaseDraftOptions extends SuiteTuning {
  readonly config: HarnessConfig;
  readonly assets: AssetSet;
  /**
   * 跑用例时用哪个 agent。
   *
   * 多 agent 工程必填：`runSuite` 在「有多个 agent 但没指定」时直接拒绝，
   * 而那一拒会让 `rsi case draft` 在委派工程里**整个用不了**（`examples/rsi-relay`
   * 实测）。它不是 `SuiteTuning` 的一部分 —— 那是「怎么跑」，这是「跑谁」。
   */
  readonly agent?: string | undefined;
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
  /** 被拒时问题在哪一侧（见 `judgeDraft`）—— 决定下一步是改断言还是重跑 */
  readonly blame?: DraftBlame | undefined;
  /** 绿跑的稳定度：`flaky` 说明这次修复不可重复 */
  readonly stability?: DraftStability | undefined;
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

// 形态与提升的实现在 `case/draft-file.ts`，起点推导在 `case/draft-fix.ts`。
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
} from './draft-file.js';
export { assetsBeforeFix, resolveFix } from './draft-fix.js';
// 读数与判定在 `case/draft-reading.ts`；形态与提升在 `case/draft-file.ts`；
// 起点推导在 `case/draft-fix.ts`。re-export 保持调用方的导入面不变。
export type { DraftBlame, DraftStability, RunReading } from './draft-reading.js';

export async function draftCases(opts: CaseDraftOptions): Promise<DraftReport> {
  const entry = resolveFix(opts.config, opts.from);
  const preAssets = assetsBeforeFix(opts.assets, entry);
  const all = loadEvalCases(opts.config.evalsDir);
  const known = new Map(all.map((c) => [c.name, c]));
  const maxAssertions = opts.maxAssertions ?? 4;
  const outcomes: CaseDraftOutcome[] = [];
  /** 本次已起草过的参数化模板（按模板文件路径）：同一模板的多行只该花一次钱 */
  const draftedTemplates = new Set<string>();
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
    const tpl = base.template;
    // 断言写在模板里，所以同一个模板的 N 行只起草一次：第二行会写出同一份草稿，
    // 而它连名字都撞（`<模板>--strict`）—— 除了多花一遍模型钱没有别的结果
    if (tpl !== undefined) {
      if (draftedTemplates.has(tpl.path)) {
        outcomes.push({
          case: base.name,
          status: 'skipped',
          note: `同一参数化模板（${tpl.name}）的其它行已在本次起草中处理 —— 断言写在模板里，对全部数据行同时生效`,
          assertions: [],
        });
        continue;
      }
      draftedTemplates.add(tpl.path);
    }
    // 去重（C3）在**花钱之前**：同一场景已经有另一条用例在测时，起草出来的东西
    // 只会是重复项，而红绿双跑本身要跑两遍评测。拒它不花一分钱。
    // 参数化模板的比较池里要先剔掉它自己展开出来的行：那些行的任务文本就是模板的
    // 任务文本，互相比较会把「自己」当成覆盖者
    const pool = tpl === undefined ? all : all.filter((c) => c.template?.path !== tpl.path);
    const cover = coveredBy(base, pool, opts.cases);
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
  const tpl = base.template;
  // 断言写回**模板**（对 N 行同时生效），而不是写到这一行上 —— 行没有自己的文件
  const target = tpl === undefined ? base : loadCaseFile(tpl.path);
  // ① 修复前必红。它在修复前已经通过 ⇒ 这条用例本来就没抓住那个失败，
  //    起草出来的断言也无从判别。参数化时只跑**出事的那一行**：判别力由它承担，
  //    全量留给绿跑（那是一份断言对其它数据行是否成立的检查）
  const before = await runCases(opts, preAssets, [base], false);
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
  const facts = tpl === undefined ? undefined : variantFacts(target);
  // ② 起草。格式跑偏（把解释写进断言行、写了不在白名单里的键）算这一条被拒，
  //    不拖垮整批 —— 同一次运行里其它用例的起草仍然有价值
  let drafted: Awaited<ReturnType<typeof compose>>;
  try {
    drafted = await compose(opts, base, entry, before, kind, facts?.columns);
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
  const { assertions: drawn, rationale, costUsd, costKnown } = drafted;
  /*
   * omission 的状态断言由**失败句子**补（`withEffectFallback`）：路径与期望值都是
   * 用例自己声明过的，模型漏写它时不该把整份草稿判死 —— 少了这条，这份草稿测的
   * 就不是「世界变没变」，而那是这类失败的全部内容。
   */
  let assertions: readonly string[] = withEffectFallback(kind, drawn, before.failures);
  // ④' 参数化模板：把这一行的具体值换成 {{列}}，而不是拒掉整份草稿。
  // `expenses.A-201.status=pending` 与 `expenses.{{id}}.status=pending` 在这一行上等价，
  // 后者才对所有行成立 —— 机械可做的替换不该再花一次模型调用让人回来改
  let placeholderNote = '';
  let copyNote = '';
  if (facts !== undefined && tpl !== undefined) {
    const fixed = placeholderize(assertions, facts, tpl.key);
    if (fixed.replaced.length > 0) {
      assertions = fixed.assertions;
      placeholderNote = `；断言里的 ${fixed.replaced
        .map((r) => `${r.from} → ${r.to}`)
        .join('、')} 已按模板列名占位符化`;
    }
  }
  const reject = (
    note: string,
  ): { outcome: CaseDraftOutcome; costUsd?: number; costKnown: boolean } => ({
    outcome: { case: base.name, status: 'rejected', note, assertions, rationale, red: before },
    ...(costUsd !== undefined ? { costUsd } : {}),
    costKnown,
  });
  // ③' 抄补丁：判据里出现「只有这份补丁才有的措辞」⇒ 剥掉，剩下的才是业务判据。
  // 红绿双跑证明不了「换个正确修法这条断言还成立」，所以这一步不能交给它。
  const copy = dropPatchCopy(assertions, { before: entry.before, after: entry.after });
  if (copy.dropped.length > 0) {
    assertions = copy.kept;
    copyNote = `；剥掉了 ${copy.dropped.length} 条抄补丁的断言（${copy.dropped
      .map((d) => `「${d.token}」只在这份补丁的措辞里出现`)
      .join('、')}）—— 它们测的是补丁怎么写，不是业务怎么做`;
  }
  if (assertions.length === 0) {
    return reject(
      `写出来的断言全在复述这次补丁的措辞${copyNote}。判据要能换个正确修法也成立：` +
        '请写「世界变成什么」「哪个工具带着哪个参数落地」，不要写补丁要求模型说哪句话',
    );
  }
  if (assertions.length > args.maxAssertions) {
    return reject(
      `起草了 ${assertions.length} 条断言，超过上限 ${args.maxAssertions} —— 断言越多，红绿越可能是碰巧`,
    );
  }
  // ③ 去重第二段（C3）：这几条是不是已经一字不差地写在用例里了
  const redundant = redundancyProblem(assertions, base);
  if (redundant !== undefined) return reject(redundant);
  // ④ 判据形状（C4）：omission 的正确判据是状态断言，全 contains 等于没测它
  const shape = assertionKindsOf(assertions);
  const wrongShape = shapeProblem(kind, assertions);
  if (wrongShape !== undefined) return reject(wrongShape);
  // ④' 参数化模板多一条：占位符化之后仍然写死的话才拒（那种断言换一行就永远红）
  const rowSpecific =
    facts === undefined || tpl === undefined
      ? undefined
      : rowSpecificProblem(assertions, facts, tpl.key);
  if (rowSpecific !== undefined) return reject(rowSpecific);
  // ⑤ 草稿只含**新断言**：红绿必须由新断言自己成立，不能靠原断言兜着
  const draftName = `${target.name}--strict`;
  const draftPath = join(draftsDir(opts.config), `${draftName}.md`);
  mkdirSync(draftsDir(opts.config), { recursive: true });
  atomicWrite(draftPath, renderDraft(target, assertions, { split: false }));
  const redCases =
    tpl === undefined
      ? loadCaseFileExpanded(draftPath)
      : keyedRow(loadCaseFileExpanded(draftPath), tpl, target.name);
  // 评测期抛错（例如断言声明了 `expect_effects` 但工程没有工具桩）不能中断整批起草：
  // 那是一次「这份草稿不可判定」，不是「这次起草跑了」。转成 rejected 并保留原因。
  let red: RunReading;
  try {
    red = await runCases(opts, preAssets, redCases, true);
  } catch (err) {
    if (err instanceof HarnessError) return reject(`红跑没能开始：${err.message}`);
    throw err;
  }
  // 绿跑跑**并集**（= 落盘的形态，H-5）：只跑新断言会验一个不会落盘的形状 ——
  // 原断言若在新资产上仍不成立，提升后的用例立刻红，而账本会把这次写成「已验证」。
  // 差别只在绿跑这一侧：红跑的判别力仍由新断言自己承担（那是刻意的）
  atomicWrite(draftPath, renderDraft(target, assertions, { split: true }));
  const greenCases = loadCaseFileExpanded(draftPath);
  let green: RunReading;
  try {
    green = await runCases(opts, opts.assets, greenCases, true);
  } catch (err) {
    if (err instanceof HarnessError) return reject(`绿跑没能开始：${err.message}`);
    throw err;
  }
  const verdict = judgeDraft(red, green, assertions);
  const ok = verdict.ok;
  // 参数化时多一句「跑了几行」：一份断言对 N 行同时生效，绿跑的样本数就是这件事的证据
  const rowsNote =
    tpl === undefined
      ? ''
      : `（参数化模板 ${target.name}：红跑 ${redCases.length} 行，绿跑全部 ${greenCases.length} 行）`;
  const note = `${verdict.note}${rowsNote}${placeholderNote}${copyNote}`;
  const status = ok ? 'verified' : 'rejected';
  // 被拒的草稿留回「只有新断言」的形态：人要改的是那几条，而不是并集
  if (!ok) atomicWrite(draftPath, renderDraft(target, assertions, { split: false }));
  writeSidecar(draftPath, {
    case: draftName,
    status,
    note,
    ...(verdict.blame === undefined ? {} : { blame: verdict.blame }),
    ...(verdict.stability === undefined ? {} : { stability: verdict.stability }),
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
    outcome: {
      case: base.name,
      status,
      note,
      assertions,
      rationale,
      red,
      green,
      path: draftPath,
      ...(verdict.blame === undefined ? {} : { blame: verdict.blame }),
      ...(verdict.stability === undefined ? {} : { stability: verdict.stability }),
    },
    ...(costUsd !== undefined ? { costUsd } : {}),
    costKnown,
  };
}

/**
 * 草稿展开后只留出事的那一行（红跑用）。
 *
 * 找不到就报错而不是「随便挑一行」：那说明 CSV 在起草过程中变了（行被删/主键改了），
 * 此时跑哪一行都不是这次失败的那一行，红/绿结论也就无从谈起。
 */
function keyedRow(
  rows: readonly EvalCase[],
  tpl: NonNullable<EvalCase['template']>,
  name: string,
): EvalCase[] {
  const hit = rows.filter((r) => r.template?.key === tpl.key);
  if (hit.length === 0) {
    throw new HarnessError(
      'eval.invalid',
      `草稿展开后没有 ${name}[${tpl.key}] 这一行 —— variants 的数据行在起草过程中变了吗`,
    );
  }
  return hit;
}
