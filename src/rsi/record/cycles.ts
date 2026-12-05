import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { HarnessConfig, WorkspacePaths } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import { atomicWrite } from '../../util/atomic.js';
import { objectAt, readJsonObject, requiredText } from '../../util/shape.js';
import { cyclesDir } from '../paths.js';
import type { CycleReport, FailureMode, Proposal, VerifyOutcome } from '../types.js';

/**
 * `cycles/*.json` 的**唯一读入口**。
 *
 * 抽这件不是因为「文件太长」，是因为同一份目录此前有两份读实现（`regress` 找候选基准、
 * `ledger` 拼决策史），而且两份的健壮性不一致：`regress` 检查了 `verified` 是不是数组，
 * `ledger` 直接 `for...of` —— 同一条坏记录，`rsi regress` 报 `HarnessError`，
 * `rsi ledger` 抛原生 `TypeError: report.verified is not iterable`。
 *
 * 两条策略现在只有一处：
 *
 * 1. **坏记录拒绝跳过**。静默跳过会让「预测兑现率」失去意义（分母被悄悄改小），
 *    所以读失败一律 `rsi.no_signal`，并带上路径与下标 —— 报错要能直接定位到文件。
 * 2. **版本迁移集中在这里**。`schema` 是写入侧打的标；没有它的记录按 0（
 *    版本化之前的格式）处理，字段缺失的兜底也全部落在本文件，别处不再各自 `??`。
 *
 * 字段校验只做「能立刻证伪」的那几条：`verified[].proposal.id`、`verified[].candidate.cases`、
 * `accepted[].id`。这三条正好是三个消费点（`findCandidate` / `ledger` / `rounds`）会
 * 立刻解引用的路径 —— 校验深度按「谁会立刻崩」定，不追求完整 schema。
 */
/**
 * 3 = 2026-11-27：`verified[].proposal.patch` 之外多了两个**只增字段** ——
 * `holdoutBatch`（这一轮用了哪批留出集）与 `shrink`（这一轮是不是简化轮）。
 * 两者都是可选的，所以读侧不必迁移：缺失就是「那一轮还没有这个概念」，
 * 而不是「那一轮没这么做」。bump 的意义在于**写入侧自证**，让将来的人能凭版本号
 * 判断一份记录"知道哪些事"。
 */
/**
 * 4 = 2026-12-02：新增 `pending`（过了门但按 `--require-approval` 等人批的提案）。
 * 只增字段，读侧不必迁移：缺席 = 那一轮没有待批项（旧记录本来也不可能有）。
 * bump 的意义仍是**写入侧自证** —— 凭版本号能判断「这份记录知道哪些事」。
 */
/**
 * 5 = 2026-12-03：`verified[]` 里多了一个可选 `holdoutSkipped`（留出集**没验成**的原话）。
 *
 * 它是「没验过」与「验过、答案是否」的分界：缺席 + 无 `holdout` 的老记录，读者无法
 * 判断那一轮到底是「没配留出集」还是「配了没验成」—— 而判重（`prior-attempts.ts`）
 * 恰恰按这个区别决定要不要搬结论。旧记录缺少它不会读错（一律当「不知道」，宁可不省），
 * 所以只增、不迁移。
 */
/**
 * 6 = 2026-12-05：新增 `engineering`（不是资产缺陷的失败：端点/超时/run 抛出）。
 *
 * 只增字段，读侧不必迁移：缺席 = 这一轮没有工程故障（或旧记录）。bump 的意义是
 * **写入侧自证** —— 凭版本号能判断「这份记录分得清『修不了』与『没失败』」。
 */
export const CYCLE_SCHEMA = 6;

/**
 * 简化轮记录 —— 这一轮只接受净简化提案时的排期状态。
 *
 * 形状必须与写入侧（`cycle/cycle-report.ts`）**一致**。2026-12-02 之前这里声明成
 * `boolean`，解析时也按 boolean 过滤：写入的是一个对象，于是对象被**静默丢弃**，
 * `shrinkStateOf` 读遍历史也看不到任何一次简化轮 —— 「走过一轮简化轮就复位」这条规则
 * 从未生效，连续两次成本被拒之后就永久卡在简化轮，而「改一个写错的数字」这类提案
 * 字数几乎不变，永远过不了 5% 的缩减门槛。
 *
 * 只校验 `required` 是布尔：其余字段用于审计与理由渲染，坏一条不该让整本账读不出来。
 */
export interface ShrinkRecord {
  readonly required: boolean;
  readonly reason?: string | undefined;
  readonly sinceShrink: number;
  readonly growth: number;
  readonly basis: 'cost' | 'tokens' | 'mixed' | 'unknown';
  readonly costRejects?: number | undefined;
}

function isShrinkRecord(v: unknown): v is ShrinkRecord {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { required?: unknown }).required === 'boolean'
  );
}

/**
 * 读一条 `shrink` 字段 —— 对象与**早期布尔**两种形状都要认。
 *
 * 0.8.x 之前写的是 `shrink: shrink.required`（裸布尔），之后改成了完整状态对象。读侧
 * 只认一种，另一半记录就会被静默丢弃：先认对象时老的轮次「不是简化轮」，先认布尔时
 * 新的轮次全都不是 —— 而简化轮配额正是靠这份历史判「要不要刹车」。
 */
function shrinkRecordOf(v: unknown): ShrinkRecord | undefined {
  if (typeof v === 'boolean') {
    return { required: v, sinceShrink: 0, growth: 0, basis: 'unknown' };
  }
  return isShrinkRecord(v) ? v : undefined;
}

/**
 * `holdoutBatch` 在记录里的形状 —— 与写入侧（`cycle/cycle-report.ts`）一致。
 *
 * 2026-12-03 之前这里声明成 `string`、解析时也只认字符串，而写入侧一直是一个对象：
 * 对象被**静默丢弃**，于是库里 `holdout_batch` 列恒为 null、看板永远显示「没用到批次」。
 * 与 `shrink` 那次是同一个错法（见上面的长注释），所以这次把解析写全，而不是再换个
 * `?? undefined` 糊过去。
 */
export interface HoldoutBatchRecord {
  readonly phase: number;
  readonly cases: readonly string[];
  readonly priorUses: number;
  readonly enforced: boolean;
  readonly promoted?: readonly string[] | undefined;
}

function stringsOf(v: unknown): readonly string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

function holdoutBatchOf(v: unknown): HoldoutBatchRecord | undefined {
  if (typeof v !== 'object' || v === null) return undefined;
  const o = v as Record<string, unknown>;
  // `phase` 与 `cases` 是「这一批是哪批」的全部信息，缺一个就说不清 —— 宁可当成
  // 没有（与旧行为一致），也不读出一个半拉子批次
  if (typeof o.phase !== 'number' || !Array.isArray(o.cases)) return undefined;
  return {
    phase: o.phase,
    cases: stringsOf(o.cases),
    priorUses: typeof o.priorUses === 'number' ? o.priorUses : 0,
    enforced: o.enforced === true,
    ...(Array.isArray(o.promoted) ? { promoted: stringsOf(o.promoted) } : {}),
  };
}

export interface CycleRecord {
  readonly path: string;
  /** 记录格式版本；0 = 版本化之前写下的（那时连 `at` 都没有） */
  readonly schemaVersion: number;
  readonly cycleId: string;
  readonly at: string | undefined;
  /**
   * 排序 / 取最近用的毫秒时刻：`at` 字段优先，文件名兜底。
   *
   * 文件名只该给人看，但老记录没有 `at`，只能从 `2026-11-20T14-30-05-123Z` 反解 ——
   * 解析失败返回 0（排到最后），而不是抛错：老记录不该让整本账读不出来。
   */
  readonly timeMs: number;
  readonly dryRun: boolean;
  readonly verified: readonly VerifyOutcome[];
  readonly accepted: readonly Proposal[];
  /**
   * 本轮花了多少（token / 美元）与它是不是简化轮 / 用了哪批留出集。
   *
   * 这四个字段是 2026-11-29 加进**读侧**的（写侧早就在落盘）：看板要在"轮次表"里
   * 直接显示成本与批次，而此前只有 `raw` 里能读到 —— 于是文件后端要么不带这两个数
   * （与库后端显示不一致），要么为了它把 800 份记录再读一遍。
   */
  readonly tokens?: number | undefined;
  readonly costUsd?: number | undefined;
  readonly shrink?: ShrinkRecord | undefined;
  /** 这一轮用了哪批留出集；缺席 = 没配 / 没走到 / 没验成（三者靠 `holdoutSkipped` 区分） */
  readonly holdoutBatch?: HoldoutBatchRecord | undefined;
  /**
   * 这一轮采集到的失败模式（原样，含 `cases` 与 `targets`）。
   *
   * 加进读侧而不是让 `rsi case draft --mode` 自己再读一次 JSON：`cycles/` 只许有一个
   * 读入口（AGENTS.md），而「某个模式今天还在不在」正是第二个读点最想干的事。
   * 缺席 = 老记录 / 那一轮没有失败样本。
   */
  readonly modes?: readonly FailureMode[] | undefined;
  /**
   * 这一轮里**不是资产缺陷**的失败（见 `CycleReport.engineering`）。
   *
   * 与 `modes` 分开读：把两组混起来，`rsi ledger` 与看板会把「端点挂了 5 条」
   * 报成「有 5 个失败模式等着被修」，于是下一轮又在同一批失败上白提一次案。
   * 缺席 = 这一轮没有工程故障。
   */
  readonly engineering?: readonly FailureMode[] | undefined;
}

/**
 * 解析结果的进程内缓存：路径 → 指纹 + 记录。
 *
 * 为什么需要它：这一层是**全量读**，每次调用都把目录下所有 JSON 重新 parse 一遍。
 * `rsi --watch` 与看板回填是长进程，每轮都要读一次完整历史 —— 于是耗时随轮次数
 * 线性增长（800 份记录 × 每份几十 KB），而 99% 的文件一个字都没变。轮次记录是
 * **不可变**的（`atomicWrite` 写新文件名，从不改写），所以「文件没变」就等于
 * 「解析结果没变」，这正是缓存最安全的那种形状。
 *
 * 键取 `mtimeMs + size`，两者都不变才复用：
 * - 只比 mtime 会让「同 mtime 的两次写」误判（某些文件系统 mtime 精度是秒级）；
 * - 只比 size 更糟 —— 一轮记录改个数字，字节数常常一样。
 *
 * 返回值仍然是**每次新建的数组**（元素共享）：调用方会 `sort` / `filter` 这个数组，
 * 而 `CycleRecord` 是 readonly，共享元素不会让谁改到别人的历史。
 */
const parsed = new Map<string, { mtimeMs: number; size: number; record: CycleRecord }>();

/** 写侧主动失效：本进程刚写的记录必须立刻读得到，不依赖文件系统的 mtime 分辨率 */
export function forgetCycle(path: string): void {
  parsed.delete(path);
}

/** 读全部轮次记录（按文件名排序 = 时间序）。目录不存在返回空数组。 */
export function readCycles(config: WorkspacePaths): CycleRecord[] {
  const dir = cyclesDir(config);
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir)
    // 以 `.` 开头的一律不是轮次记录：`.DS_Store`、macOS 跨卷/解压时生成的
    // AppleDouble `._*.json`（它是**二进制元数据**却带着 `.json` 后缀）。
    // 这条不是洁癖——容器部署会把工作区打成 tar 上岛，`._*` 跟着进去后，
    // 「坏记录拒绝跳过」的策略会让回填整体失败、容器无限重启。实测 2026-11-29。
    .filter((f) => !f.startsWith('.') && f.endsWith('.json'))
    .sort();
  const out: CycleRecord[] = [];
  const alive = new Set<string>();
  for (const file of files) {
    const path = join(dir, file);
    alive.add(path);
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(path);
    } catch {
      // `readdir` 与 `stat` 之间文件被删（目录滚动清理）不是坏记录，是竞态 ——
      // 跳过它，别把「这条已经没了」报成「这条读不出来」
      parsed.delete(path);
      continue;
    }
    const hit = parsed.get(path);
    if (hit !== undefined && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
      out.push(hit.record);
      continue;
    }
    const record = readCycle(path);
    parsed.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, record });
    out.push(record);
  }
  // 清掉已经不在目录里的条目：不清理只是泄漏，但长进程里目录会被滚动清理，
  // 而「一轮一文件」意味着泄漏量等于历史总量
  for (const key of parsed.keys()) if (!alive.has(key)) parsed.delete(key);
  return out;
}

function readCycle(path: string): CycleRecord {
  const raw = readJsonObject(path, (message, cause) => {
    throw new HarnessError('rsi.no_signal', `坏掉的轮次记录 ${message} —— 账本拒绝跳过它`, cause);
  });
  const fail = (message: string): never => {
    throw new HarnessError('rsi.no_signal', `${path}: ${message} —— 账本拒绝读坏记录`);
  };

  // 老记录一定有 cycleId（它同时是文件名来源），但人手改名/早期手工文件可能缺 ——
  // 用文件名兜底而不是报错：cycleId 是「哪一轮」的标识，文件名就是它的来源
  const cycleId =
    typeof raw.cycleId === 'string' && raw.cycleId.trim() !== ''
      ? raw.cycleId
      : basename(path, '.json');
  const at = typeof raw.at === 'string' ? raw.at : undefined;
  const verified = arrayAt(raw.verified, `${path} 的 verified`, fail).map((v, i) =>
    verifyAt(v, `${path} 的 verified[${i}]`, fail),
  );
  const accepted = arrayAt(raw.accepted, `${path} 的 accepted`, fail).map((p, i) => {
    const o = objectAt(p, `${path} 的 accepted[${i}]`, fail);
    requiredText(o.id, `${path} 的 accepted[${i}].id`, fail);
    return o as unknown as Proposal;
  });

  return {
    path,
    schemaVersion: typeof raw.schema === 'number' ? raw.schema : 0,
    cycleId,
    at,
    timeMs: timeOf(at, cycleId),
    dryRun: raw.dryRun === true,
    verified,
    accepted,
    ...(typeof raw.tokens === 'number' ? { tokens: raw.tokens } : {}),
    ...(typeof raw.costUsd === 'number' ? { costUsd: raw.costUsd } : {}),
    ...(() => {
      const shrink = shrinkRecordOf(raw.shrink);
      return shrink === undefined ? {} : { shrink };
    })(),
    ...(() => {
      const batch = holdoutBatchOf(raw.holdoutBatch);
      return batch === undefined ? {} : { holdoutBatch: batch };
    })(),
    // 只做「是个数组」这一层校验：模式对象的字段由 `FailureMode` 的类型保证，
    // 而手工改坏一条模式不该让整本账读不出来（坏记录策略只管结构，不管内容）
    ...(Array.isArray(raw.modes) ? { modes: raw.modes as readonly FailureMode[] } : {}),
    // 与 `modes` 同一条宽容度：这一组是**诊断**用的，坏一条不该让账本拒绝读整轮
    ...(Array.isArray(raw.engineering)
      ? { engineering: raw.engineering as readonly FailureMode[] }
      : {}),
  };
}

function verifyAt(v: unknown, where: string, fail: (m: string) => never): VerifyOutcome {
  const o = objectAt(v, where, fail);
  const proposal = objectAt(o.proposal, `${where}.proposal`, fail);
  requiredText(proposal.id, `${where}.proposal.id`, fail);
  const candidate = objectAt(o.candidate, `${where}.candidate`, fail);
  arrayAt(candidate.cases, `${where}.candidate.cases`, fail);
  return o as unknown as VerifyOutcome;
}

function arrayAt(v: unknown, where: string, fail: (m: string) => never): readonly unknown[] {
  if (!Array.isArray(v)) fail(`${where} 应是数组`);
  return v;
}

/** `at` 优先，文件名兜底；两者都读不出时间就是 0（排到最后，但不阻塞） */
function timeOf(at: string | undefined, cycleId: string): number {
  if (at !== undefined) {
    const t = Date.parse(at);
    if (!Number.isNaN(t)) return t;
  }
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/.exec(cycleId);
  if (m === null) return 0;
  const t = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`);
  return Number.isNaN(t) ? 0 : t;
}

/**
 * `2026-11-20T14-30-05-123Z`：ISO 直接当文件名，字典序即时间序。
 *
 * 对外导出是因为**手工采纳**也要先拿到 id 才能记留出集消耗（见 `acceptFrom`）：
 * 消耗账在轮次记录之前写，两者必须用同一个 id，否则「这一批被哪一轮用掉的」对不上。
 */
export function makeCycleId(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/**
 * 落一份轮次记录。**自动 RSI 与手工采纳共用** —— 手工 `rsi accept` 若不落记录，
 * `rsi regress` 就永远找不到那次采纳的基准（于是手工采纳的改动永远监测不到），
 * `rsi ledger` 也只能把它标成 `unverified`。
 */
export function writeCycle(
  config: HarnessConfig,
  body: Omit<CycleReport, 'cycleId' | 'path' | 'at'>,
  cycleId = makeCycleId(),
): CycleReport {
  // 时刻写成**字段**，不靠文件名反解：文件名是给人看的，不该同时是数据接口
  const at = new Date().toISOString();
  const path = persistCycle(config, { at, cycleId, ...body });
  return { at, ...body, cycleId, path };
}

function persistCycle(config: HarnessConfig, report: Omit<CycleReport, 'path'>): string {
  const dir = cyclesDir(config);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${report.cycleId}.json`);
  // 与 journal 同款：写到一半崩了不能留下半个 cycle JSON —— 那是 RSI 唯一的审计依据。
  // `schema` 一起写：读取侧（cycles.ts）靠它做迁移，没有它只能按「版本化之前」猜
  atomicWrite(path, `${JSON.stringify({ ...report, schema: CYCLE_SCHEMA }, null, 2)}\n`);
  // 刚写的这一份必须立刻读得到：不依赖 mtime 分辨率，也不依赖「缓存键刚好变了」
  forgetCycle(path);
  return path;
}

/**
 * 按模式 id 找**最近一轮**里那个失败模式。
 *
 * 模式 id 是 `<kind>:<signature 指纹>` —— 签名归一化过，所以同一个坏法跨轮次是这个
 * 同一个 id。取最近的一轮（`readCycles` 按时间序）而不是全量合并：判据要长在**此刻
 * 还在失败**的那些用例上，而上一轮已经修好的模式再起草，红跑会直接说「修复前就通过」。
 */
export function findFailureMode(
  config: WorkspacePaths,
  modeId: string,
): { readonly cycleId: string; readonly mode: FailureMode } | undefined {
  const cycles = readCycles(config);
  for (let i = cycles.length - 1; i >= 0; i--) {
    const cycle = cycles[i];
    if (cycle === undefined) continue;
    const hit = cycle.modes?.find((m) => m.id === modeId);
    if (hit !== undefined) return { cycleId: cycle.cycleId, mode: hit };
  }
  return undefined;
}
