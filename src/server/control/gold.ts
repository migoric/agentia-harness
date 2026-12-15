/**
 * 人工标注（判官校准样本 `evals/judge-gold.json`）的读写与校验。
 *
 * 这是**人的**写路径：它和 RSI 的写权限是两本账。RSI 仍然不许碰 `evals/`（不变量 1）；
 * 这里允许 annotator/approver 通过 web 改校准样本，但必须满足：
 * - 乐观锁：带当前文件指纹，指纹不符 409（两人同时标，后提交的不能覆盖先提交的）；
 * - 逐条校验：rubric 必须真实可读、必须落在 `evals/` 内，passes 是布尔；
 * - 校准门槛随读数一起给出（≥8 条 / 一致率 ≥0.85），页面不用自己记数字。
 *
 * 一致率本身要跑判官（要模型调用），不在 GET 里现算：展示最近一份带
 * `judgeCalibration` 的报告读数，并说明它来自哪份报告。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { HarnessConfig } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import {
  CALIBRATION_MIN_AGREEMENT,
  CALIBRATION_MIN_ENTRIES,
  type GoldEntry,
  readGold,
  readRubric,
} from '../../evals/judge/judge.js';
import type { ReadStore } from '../../store/index.js';
import { atomicWrite } from '../../util/atomic.js';
import { fingerprint } from '../../util/hash.js';

export const GOLD_FILE = 'judge-gold.json';
const MAX_ENTRIES = 500;

export interface GoldRubricInfo {
  readonly path: string;
  readonly title: string | undefined;
  readonly checks: readonly string[];
}

export interface GoldCalibrationView {
  readonly entries: number;
  readonly minEntries: number;
  readonly minAgreement: number;
  /** 只按条数看的门槛（一致率要跑判官才有） */
  readonly enoughEntries: boolean;
  readonly latest: {
    readonly model: string;
    readonly entries: number;
    readonly agreement: number;
    readonly rubrics: readonly string[];
    readonly report: string;
    readonly at: string | undefined;
  } | null;
}

export interface GoldView {
  readonly file: string;
  readonly exists: boolean;
  readonly fingerprint: string | null;
  readonly entries: readonly GoldEntry[];
  readonly rubrics: readonly GoldRubricInfo[];
  readonly calibration: GoldCalibrationView;
}

export function goldPath(config: HarnessConfig): string {
  return join(config.evalsDir, GOLD_FILE);
}

function hashOf(text: string): string {
  return fingerprint(text);
}

function rel(config: HarnessConfig, file: string): string {
  return relative(config.root, file).split(sep).join('/');
}

/** 当前文件指纹；文件不存在给 null（新建时用 null 当基线） */
export function goldFingerprint(config: HarnessConfig): string | null {
  const file = goldPath(config);
  if (!existsSync(file)) return null;
  return hashOf(readFileSync(file, 'utf8'));
}

/** 读现有样本；文件不存在给空数组；坏文件照旧按 eval.invalid 抛 */
export function readGoldEntries(config: HarnessConfig): {
  exists: boolean;
  entries: GoldEntry[];
} {
  const file = goldPath(config);
  if (!existsSync(file)) return { exists: false, entries: [] };
  return { exists: true, entries: readGold(file, rel(config, file)) };
}

/** 把 rubric 路径解析到 evals/ 内；跑出去（绝对路径 / ..）拒绝 */
function rubricFile(config: HarnessConfig, rubric: string): string {
  if (rubric.trim() === '' || isAbsolute(rubric)) {
    throw new HarnessError(
      'control.invalid',
      `rubric 必须是 evals/ 内的相对路径（收到 "${rubric}"）`,
    );
  }
  const base = resolve(config.evalsDir);
  const file = resolve(base, rubric);
  if (file !== base && !file.startsWith(base + sep)) {
    throw new HarnessError('control.invalid', `rubric 越出了 evals/：${rubric}`);
  }
  return file;
}

/** 列 `evals/` 下的评分清单（`.md`，跳过 judge-gold 与 `_drafts`） */
export function listRubrics(config: HarnessConfig): GoldRubricInfo[] {
  const out: GoldRubricInfo[] = [];
  walkMarkdown(config.evalsDir, (file) => {
    const relPath = relative(config.evalsDir, file).split(sep).join('/');
    if (relPath.startsWith('_')) return;
    try {
      const r = readRubric(file, relPath);
      out.push({ path: relPath, title: r.title, checks: r.checks });
    } catch {
      // 不是清单的 md（很可能是用例）—— 列清单只列能按清单读的，不报错
    }
  });
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

function walkMarkdown(dir: string, onFile: (file: string) => void): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith('.')) continue;
    const full = join(dir, name);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) walkMarkdown(full, onFile);
    else if (name.endsWith('.md')) onFile(full);
  }
}

/** 从最近几份报告里找最近一次判官校准读数 */
export async function latestCalibration(store: ReadStore): Promise<GoldCalibrationView['latest']> {
  try {
    const page = await store.runs({ limit: 8 });
    for (const item of page.items) {
      const detail = await store.run(item.name);
      const raw = detail?.raw as
        | {
            finishedAt?: unknown;
            judgeCalibration?: {
              model?: unknown;
              entries?: unknown;
              agreement?: unknown;
              rubrics?: unknown;
            };
          }
        | undefined;
      const cal = raw?.judgeCalibration;
      if (cal === undefined || typeof cal.agreement !== 'number') continue;
      return {
        model: typeof cal.model === 'string' ? cal.model : 'unknown',
        entries: typeof cal.entries === 'number' ? cal.entries : 0,
        agreement: cal.agreement,
        rubrics: Array.isArray(cal.rubrics)
          ? cal.rubrics.filter((r): r is string => typeof r === 'string')
          : [],
        report: item.name,
        at: typeof raw?.finishedAt === 'string' ? raw.finishedAt : (item.finishedAt ?? undefined),
      };
    }
  } catch {
    // 读数层坏了不该让标注页打不开；一致率一栏显示「暂无」即可
  }
  return null;
}

export async function goldView(config: HarnessConfig, store: ReadStore): Promise<GoldView> {
  const { exists, entries } = readGoldEntries(config);
  const latest = await latestCalibration(store);
  const calibration: GoldCalibrationView = {
    entries: entries.length,
    minEntries: CALIBRATION_MIN_ENTRIES,
    minAgreement: CALIBRATION_MIN_AGREEMENT,
    enoughEntries: entries.length >= CALIBRATION_MIN_ENTRIES,
    latest,
  };
  return {
    file: rel(config, goldPath(config)),
    exists,
    fingerprint: exists ? goldFingerprint(config) : null,
    entries,
    rubrics: listRubrics(config),
    calibration,
  };
}

/** 校验每条样本并返回规范化后的数组 */
export function validateGoldEntries(config: HarnessConfig, raw: unknown): GoldEntry[] {
  if (!Array.isArray(raw)) {
    throw new HarnessError('control.invalid', 'entries 必须是数组');
  }
  if (raw.length > MAX_ENTRIES) {
    throw new HarnessError('control.invalid', `条目太多（${raw.length}，上限 ${MAX_ENTRIES}）`);
  }
  const out: GoldEntry[] = [];
  for (const [i, item] of raw.entries()) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new HarnessError('control.invalid', `entries[${i}] 必须是对象`);
    }
    const o = item as Record<string, unknown>;
    const rubric = typeof o.rubric === 'string' ? o.rubric.trim() : '';
    const task = typeof o.task === 'string' ? o.task : '';
    const output = typeof o.output === 'string' ? o.output : '';
    if (rubric === '') throw new HarnessError('control.invalid', `entries[${i}].rubric 不能为空`);
    if (task.trim() === '') {
      throw new HarnessError('control.invalid', `entries[${i}].task 不能为空`);
    }
    if (output.trim() === '') {
      throw new HarnessError('control.invalid', `entries[${i}].output 不能为空`);
    }
    if (typeof o.passes !== 'boolean') {
      throw new HarnessError('control.invalid', `entries[${i}].passes 必须是 true/false`);
    }
    // rubric 必须可读，且必须是清单（不然校准第一步读清单就炸，而那时才说太晚）
    try {
      readRubric(rubricFile(config, rubric), `entries[${i}]`);
    } catch (e) {
      throw new HarnessError(
        'control.invalid',
        `entries[${i}].rubric 不可用：${e instanceof Error ? e.message : String(e)}`,
      );
    }
    out.push({ rubric: rubric.split(sep).join('/'), task, output, passes: o.passes });
  }
  return out;
}

/** 保存样本（乐观锁 + 校验 + 原子写）。返回保存后的视图（一致率沿用旧读数） */
export async function saveGold(
  config: HarnessConfig,
  store: ReadStore,
  input: { fingerprint?: unknown; entries?: unknown },
): Promise<{ changed: number; view: GoldView }> {
  const current = goldFingerprint(config);
  const given = input.fingerprint;
  if (given !== null && typeof given !== 'string') {
    throw new HarnessError('control.invalid', '需要 fingerprint（当前文件指纹；新建时给 null）');
  }
  if (given !== current) {
    throw new HarnessError(
      'control.conflict',
      `标注文件已被改过（当前指纹 ${String(current)}，请求基于 ${String(given)}）—— 重新加载后再保存`,
    );
  }
  const entries = validateGoldEntries(config, input.entries);
  // 门槛只是**提示**（随视图返回），不阻止保存：先标够是人的节奏，门槛由 judge_gate 自己把关
  mkdirSync(config.evalsDir, { recursive: true });
  atomicWrite(goldPath(config), `${JSON.stringify(entries, null, 2)}\n`);
  const view = await goldView(config, store);
  return { changed: entries.length, view };
}
