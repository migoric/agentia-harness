/**
 * `@migor/agentia-harness` —— 基于 `@migor/agentia` 的 Agent harness 工程基座。
 *
 * 五层职责，刻意不重叠：
 *
 * | 层 | 做什么 | 依赖 |
 * |---|---|---|
 * | `assets/` | 把 Markdown 变成可装配、可锁版本的能力 | 无（纯文件） |
 * | `run/` | 装配与执行：一次运行、trace 事实（工具调用、收尾原因） | agentia |
 * | `evals/` | 断言与回归门：用例、跑分、报告、否决权 | agentia + `run/` |
 * | `rsi/` | 采集→归因→提案→验证→采纳（`code/` 是 L2：补丁验证与回滚） | 上面三层 |
 * | `store/` | 盘/库两个后端 + `read/` 里的读数适配器 | `rsi/` 与下面诸层 |
 *
 * `run/` 内部按「怎么被装配、怎么被读出」分成 `trace/` `stub/` `assembly/` `probe/`
 * `remote/` 五个子域，根只留编排（`runner` / `case-runner` / `turn-merge`）。
 * 它此前是 23 个文件平铺 —— 找「改 trace 的读取会不会波及远程」只能靠打开文件。
 * 配置同理不再散成 `config-*.ts`：`config/index.ts` 是入口，`balance` / `pricing` /
 * `remote` 是切面。
 *
 * `rsi/` 不直接调用模型做「归因」，只在「提案」一步用模型 —— 归因必须确定，
 * 否则闭环的每一步都在猜。L2（`rsi/code/`）连提案都不用模型：它只负责把外部给的
 * diff 验证、留痕、落盘、回滚。
 *
 * `rsi/` 里 72 个文件曾经平铺在一个目录。现在按闭环阶段分区（`record/` `budget/`
 * `detect/` `propose/` `verify/` `accept/` `case/` `code/` `cycle/`），根目录只留
 * `loop.ts`（入口）与 `types.ts` / `options.ts` / `paths.ts`（共享词汇）。「谁可以依赖谁」
 * 不是注释里的约定：`tests/architecture.test.ts` 逐条断言，`AGENTS.md` 第一节是同一张表。
 *
 * `evals/` 同理：28 个文件曾经平铺，现在按「用例从哪来 → 怎么跑 → 说了什么 → 该不该
 * 否决」分成 `case/` `run/` `report/` `gate/`，外加谁都认识、却不出门一步的 `judge/`；
 * 根只留 `types.ts`。这一层同时钉住与 `run/` 的分界：执行层不认识断言，所以两边都要读的
 * `tool-events` 与 `stop-reason` 住 `run/`。
 */

export { discoverAssets } from './assets/discover.js';
export {
  type AssetDrift,
  type AssetLock,
  buildLock,
  describeDrift,
  diffLock,
  driftIsEmpty,
  type LockEntry,
  readLock,
  writeLock,
} from './assets/lockfile.js';

export {
  type AgentAsset,
  type Asset,
  type AssetBase,
  type AssetKind,
  type AssetSet,
  assetKey,
  findAsset,
  type SkillAsset,
} from './assets/types.js';
export {
  CONFIG_FILENAME,
  type HarnessConfig,
  loadConfig,
  type ModelPrice,
} from './config/index.js';
export { describeError, HarnessError, type HarnessErrorCode, isHarnessError } from './errors.js';
export { type HarvestedCase, harvestCase } from './evals/case/harvest.js';
export { loadEvalCases, TURN_SEPARATOR } from './evals/case/load.js';
export { type GateOptions, type GateResult, gate } from './evals/gate/gate.js';
export {
  EVAL_REPORT_SCHEMA_VERSION,
  reportSchemaVersion,
  summarize,
} from './evals/report/report.js';
export { HOLDOUT_GATE_OPTIONS, type SplitViews, splitReport } from './evals/report/split.js';
export {
  check,
  type RunSuiteOptions,
  runSuite,
  type SuiteTuning,
  toolInvocations,
  toolSequence,
} from './evals/run/run.js';
export {
  type AssetHit,
  type CaseResult,
  caseSetFingerprint,
  type EvalCase,
  type EvalExpect,
  type EvalReport,
  type EvalSplit,
  type ReportEnv,
  type ToolArgExpect,
} from './evals/types.js';
export {
  acceptManually,
  acceptProposal,
  journalPath,
  type RevertResult,
  revertLast,
} from './rsi/accept/accept.js';
export { readProposal, writeProposal } from './rsi/accept/manual.js';
export {
  type ApplyOptions,
  applyCodePatch,
  type CodeRevertResult,
  revertLastCode,
} from './rsi/code/apply.js';
export { parsePatch } from './rsi/code/diff.js';
export {
  type SandboxOptions,
  type SandboxResult,
  verifyInSandbox,
} from './rsi/code/sandbox.js';
export type { CodeFileState, CodeJournal, CodePatch, CodeVerify } from './rsi/code/types.js';
export {
  type RoundStopReason,
  type RoundsReport,
  type RunRoundsOptions,
  runRounds,
} from './rsi/cycle/rounds.js';
export { attribute, classify, collectFailures } from './rsi/detect/attribute.js';
export {
  buildEvidenceCorpus,
  type EvidenceCorpus,
  type EvidenceItem,
  type EvidenceOptions,
} from './rsi/detect/evidence.js';
export { type CycleOptions, runCycle } from './rsi/loop.js';
export { cyclesDir } from './rsi/paths.js';
export { LlmProposer, type ProposeContext, type Proposer } from './rsi/propose/propose.js';
export {
  DEFAULT_SHRINK_POLICY,
  isShrinkPatch,
  type ShrinkPolicy,
  type ShrinkState,
  shrinkState,
  shrinkStateOf,
} from './rsi/propose/shrink.js';
export { CYCLE_SCHEMA, type CycleRecord, readCycles, writeCycle } from './rsi/record/cycles.js';
export {
  appendJournal,
  type JournalRepair,
  liveAccepted,
  readJournal,
  repairJournal,
} from './rsi/record/journal.js';
export { type LedgerEntry, lessonsOf, readLedger } from './rsi/record/ledger.js';
export { type ChangeManifest, manifestFor, validateManifest } from './rsi/record/manifest.js';
export type {
  AssetPatch,
  CycleReport,
  FailureKind,
  FailureMode,
  FailureSample,
  HoldoutResult,
  JournalEntry,
  Proposal,
  ProposalStatus,
  TargetHint,
  VerifyOutcome,
} from './rsi/types.js';
// 运行时常量（外部提案校验要用），不能放进下面的 export type —— 那会被 TS 整段擦掉
export { FAILURE_KINDS } from './rsi/types.js';
export { type HoldoutOptions, validateHoldout } from './rsi/verify/holdout.js';
export {
  appendHoldoutUse,
  type BatchPick,
  type BatchProgress,
  describeProgress,
  type HoldoutProgress,
  type HoldoutUse,
  holdoutProgress,
  holdoutUsePath,
  pickHoldoutBatch,
  readHoldoutUses,
} from './rsi/verify/holdout-batch.js';
export {
  checkRegression,
  lastAccepted,
  type Regression,
  type RegressOptions,
  type RegressReport,
} from './rsi/verify/regress.js';
export {
  applyPatch,
  isWorthAccepting,
  renderFile,
  type VerifyOptions,
  verifyProposal,
} from './rsi/verify/verify.js';
export {
  type BuildAppOptions,
  type BuiltApp,
  buildApp,
  effectiveModel,
} from './run/assembly/app.js';
export { assertNoCycles, buildSkillTools, buildTools } from './run/assembly/tools.js';
export {
  assertEndpointKey,
  type EndpointSummary,
  endpointSummary,
  ensureEndpointEnv,
  unpricedHint,
} from './run/probe/endpoint.js';
export { type ModelUsage, modelUsage, sameModelSet } from './run/probe/model-read.js';
export {
  type CostNote,
  createRunner,
  Runner,
  type RunOptions,
  type RunOutcome,
} from './run/runner.js';
export { mergeTraces, mergeUsage } from './run/trace/trace-merge.js';
export { type CapabilityHits, capabilityHits } from './run/trace/trace-read.js';
// 落盘原语从 journal 迁到 util（2026-12-02）：通用文件操作不该挂在「账本」这个
// 领域模块上。名称与语义没变，导出位置跟着源文件走
export { appendDurable, atomicWrite } from './util/atomic.js';
