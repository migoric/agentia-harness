/**
 * 用例的 web 编辑面：列表 / 详情 / 预览校验 / 保存 / 回流 harvest / 草稿 promote。
 *
 * 校验用**内存文本**（`loadCaseTextExpanded`），不写临时文件：临时文件哪怕叫 `.tmp`
 * 也可能被另一个进程的加载器撞见，而「校验失败留下半个文件」比不校验更糟。保存前
 * 再在所有其它用例文件里查一次重名（用例名是全局唯一，跨文件也算）。
 *
 * 这些写路径都持工作区锁（与 RSI 互斥）：改用例会改变下一轮评测的判据集，与正在跑
 * 的轮次并发会让那一轮的「用例集指纹」在途中变掉。锁冲突按 409 返回。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { Trace } from '@migor/agentia';
import { discoverAssets } from '../../assets/discover.js';
import type { HarnessConfig } from '../../config/index.js';
import { reportsDir } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import { datasetsDirOf } from '../../evals/case/dataset.js';
import { harvestCase } from '../../evals/case/harvest.js';
import { loadCaseTextExpanded, loadEvalCases } from '../../evals/case/load.js';
import type { EvalCase } from '../../evals/types.js';
import { listDrafts, promoteDraft } from '../../rsi/case/draft.js';
import { withRsiLock } from '../../rsi/record/lock-guard.js';
import { readTraceLines } from '../../run/trace/trace-read.js';
import { isSafeReportName } from '../../store/read/reports.js';
import { atomicWrite } from '../../util/atomic.js';
import { fingerprint } from '../../util/hash.js';
import { type LineDiff, lineDiff } from './diff.js';

export interface CaseListItem {
  readonly name: string;
  readonly file: string;
  readonly split: string;
  readonly phase: number | null;
  readonly tags: readonly string[];
}

export interface DraftListItem {
  readonly case: string;
  readonly status: string;
  readonly note: string;
  readonly assertions: readonly string[];
}

function rel(config: HarnessConfig, file: string): string {
  return relative(config.root, file).split(sep).join('/');
}

function caseFile(config: HarnessConfig, name: string): string {
  return join(config.evalsDir, `${name}.md`);
}

const NEW_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function listCaseItems(config: HarnessConfig): {
  cases: CaseListItem[];
  drafts: DraftListItem[];
} {
  const cases = loadEvalCases(config.evalsDir).map((c) => ({
    name: c.name,
    file: rel(config, c.path),
    split: c.split ?? 'train',
    phase: c.phase ?? null,
    tags: c.tags ?? [],
  }));
  let drafts: DraftListItem[] = [];
  try {
    drafts = listDrafts(config).map((d) => ({
      case: d.case,
      status: d.status,
      note: d.note,
      assertions: d.assertions,
    }));
  } catch {
    drafts = [];
  }
  return { cases, drafts };
}

export interface CaseDetail {
  readonly name: string;
  readonly file: string;
  readonly fingerprint: string;
  readonly text: string;
  readonly split: string;
  readonly phase: number | null;
}

export function getCaseDetail(config: HarnessConfig, name: string): CaseDetail {
  const hit = loadEvalCases(config.evalsDir).find((c) => c.name === name);
  if (hit === undefined) {
    throw new HarnessError('control.not_found', `没有这条用例：${name}`);
  }
  const text = readFileSync(hit.path, 'utf8');
  return {
    name: hit.name,
    file: rel(config, hit.path),
    fingerprint: fingerprint(text),
    text,
    split: hit.split ?? 'train',
    phase: hit.phase ?? null,
  };
}

export interface CasePreview {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly diff: LineDiff;
  readonly names: readonly string[];
}

function checkCaseText(
  config: HarnessConfig,
  target: string,
  text: string,
): { errors: string[]; cases: EvalCase[] } {
  const errors: string[] = [];
  let cases: EvalCase[] = [];
  try {
    cases = loadCaseTextExpanded(text, target, datasetsDirOf(config.evalsDir));
  } catch (e) {
    errors.push(e instanceof Error ? e.message : String(e));
    return { errors, cases };
  }
  const others = new Set<string>();
  try {
    for (const c of loadEvalCases(config.evalsDir)) {
      if (c.path !== target) others.add(c.name);
    }
  } catch (e) {
    errors.push(`现有用例集读不出来，无法查重：${e instanceof Error ? e.message : String(e)}`);
  }
  for (const c of cases) {
    if (others.has(c.name)) errors.push(`用例名 "${c.name}" 已被另一条用例占用`);
  }
  if (cases.length === 0) errors.push('没有解析出任何用例');
  return { errors, cases };
}

export function previewCase(
  config: HarnessConfig,
  input: { name?: unknown; text?: unknown },
): CasePreview {
  if (typeof input.text !== 'string') {
    throw new HarnessError('control.invalid', '需要 text 字符串');
  }
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name === '') throw new HarnessError('control.invalid', '需要 name（用例名）');
  let target: string;
  let before = '';
  const existing = existsSync(join(config.evalsDir, `${name}.md`))
    ? join(config.evalsDir, `${name}.md`)
    : undefined;
  if (existing !== undefined) {
    target = existing;
    before = readFileSync(existing, 'utf8');
  } else {
    if (!NEW_NAME.test(name)) {
      throw new HarnessError(
        'control.invalid',
        `新用例名只能用字母/数字/下划线/连字符（收到 "${name}"）`,
      );
    }
    target = caseFile(config, name);
  }
  const checked = checkCaseText(config, target, input.text);
  return {
    ok: checked.errors.length === 0,
    errors: checked.errors,
    diff: lineDiff(before, input.text),
    names: checked.cases.map((c) => c.name),
  };
}

export interface CaseSaveResult {
  readonly name: string;
  readonly names: readonly string[];
  readonly file: string;
  readonly fingerprint: string;
  readonly created: boolean;
}

export function saveCase(
  config: HarnessConfig,
  input: {
    readonly name?: unknown;
    readonly text?: unknown;
    readonly fingerprint?: unknown;
    readonly create?: unknown;
  },
): CaseSaveResult {
  if (typeof input.name !== 'string' || input.name.trim() === '') {
    throw new HarnessError('control.invalid', '需要 name（用例名）');
  }
  if (typeof input.text !== 'string' || input.text.trim() === '') {
    throw new HarnessError('control.invalid', '需要非空 text');
  }
  const name = input.name.trim();
  const create = input.create === true;
  if (create) {
    if (!NEW_NAME.test(name)) {
      throw new HarnessError('control.invalid', `用例名只能用字母/数字/下划线/连字符（"${name}"）`);
    }
    if (existsSync(caseFile(config, name))) {
      throw new HarnessError('control.conflict', `${rel(config, caseFile(config, name))} 已存在`);
    }
  }
  return withRsiLock(config, 'web case save', () => {
    let target: string;
    let before: string;
    if (create) {
      target = caseFile(config, name);
      before = '';
      if (existsSync(target)) {
        throw new HarnessError('control.conflict', `${rel(config, target)} 已存在`);
      }
      if (loadEvalCases(config.evalsDir).some((c) => c.name === name)) {
        throw new HarnessError('control.conflict', `用例名 "${name}" 已存在`);
      }
    } else {
      const hit = loadEvalCases(config.evalsDir).find((c) => c.name === name);
      if (hit === undefined) throw new HarnessError('control.not_found', `没有这条用例：${name}`);
      target = hit.path;
      before = readFileSync(target, 'utf8');
      if (typeof input.fingerprint !== 'string' || input.fingerprint !== fingerprint(before)) {
        throw new HarnessError(
          'control.conflict',
          '用例在打开之后被改过（指纹不符）—— 重新加载后再保存',
        );
      }
    }
    const checked = checkCaseText(config, target, input.text as string);
    if (checked.errors.length > 0) {
      throw new HarnessError('control.invalid', `用例校验失败：${checked.errors.join('；')}`);
    }
    mkdirSync(config.evalsDir, { recursive: true });
    if (create) writeFileSync(target, input.text as string, { encoding: 'utf8', flag: 'wx' });
    else atomicWrite(target, input.text as string);
    const names = checked.cases.map((c) => c.name);
    return {
      name: names[0] ?? name,
      names,
      file: rel(config, target),
      fingerprint: fingerprint(input.text as string),
      created: create,
    };
  });
}

export interface HarvestResult {
  readonly name: string;
  readonly file: string;
  readonly summary: string;
  readonly text: string;
}

function taskFromReportFile(config: HarnessConfig, report: string, traceId: string): string {
  if (!isSafeReportName(report)) {
    throw new HarnessError('control.invalid', 'fromReport 只能是报告文件名（.json）');
  }
  const file = join(reportsDir(config), report);
  if (!existsSync(file)) {
    throw new HarnessError('control.not_found', `没有这份报告：${report}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new HarnessError('control.invalid', `${report} 不是合法 JSON`);
  }
  const cases = (parsed as { cases?: unknown }).cases;
  if (!Array.isArray(cases))
    throw new HarnessError('control.invalid', `${report} 不像一份评测报告`);
  const hit = cases.find((c) => (c as { traceId?: unknown }).traceId === traceId) as
    | { task?: unknown; turns?: unknown }
    | undefined;
  if (hit === undefined) {
    throw new HarnessError('control.not_found', `${report} 里没有 traceId=${traceId} 的用例`);
  }
  if (typeof hit.task !== 'string' || hit.task.trim() === '') {
    throw new HarnessError('control.invalid', `${report} 里那条用例没有任务原文`);
  }
  if (typeof hit.turns === 'number' && hit.turns > 1) {
    throw new HarnessError('control.invalid', '多轮用例不能直接 harvest 成单轮用例');
  }
  return hit.task;
}

function traceOf(config: HarnessConfig, prefix: string): Trace {
  let traces: Trace[];
  try {
    traces = readTraceLines(config.tracesPath).traces;
  } catch (e) {
    throw new HarnessError(
      'control.invalid',
      `读不到 trace 文件 ${rel(config, config.tracesPath)}：${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const hits = traces.filter((t) => t.traceId.startsWith(prefix));
  if (hits.length === 0) {
    throw new HarnessError(
      'control.not_found',
      `没有以 "${prefix}" 开头的 trace（评测默认不落 trace，需要 --keep-traces 跑过一次）`,
    );
  }
  if (hits.length > 1) {
    throw new HarnessError(
      'control.conflict',
      `"${prefix}" 匹配到 ${hits.length} 条 trace，请给更长的前缀`,
    );
  }
  return hits[0] as Trace;
}

export function harvestOnWeb(
  config: HarnessConfig,
  input: { traceId?: unknown; task?: unknown; fromReport?: unknown; name?: unknown },
): HarvestResult {
  const traceId = typeof input.traceId === 'string' ? input.traceId.trim() : '';
  if (traceId === '') throw new HarnessError('control.invalid', '需要 traceId');
  const inline =
    typeof input.task === 'string' && input.task.trim() !== '' ? input.task : undefined;
  const fromReport =
    typeof input.fromReport === 'string' && input.fromReport.trim() !== ''
      ? input.fromReport.trim()
      : undefined;
  if (inline !== undefined && fromReport !== undefined) {
    throw new HarnessError('control.invalid', 'task 与 fromReport 只能给一个');
  }
  return withRsiLock(config, 'web harvest', () => {
    const trace = traceOf(config, traceId);
    const task =
      inline ??
      (fromReport === undefined
        ? undefined
        : taskFromReportFile(config, fromReport, trace.traceId));
    if (task === undefined) {
      throw new HarnessError('control.invalid', 'trace 里没有任务原文：给 task 或 fromReport');
    }
    const skillNames = new Set(
      discoverAssets({
        skills: config.skillsDir,
        agents: config.agentsDir,
        tools: config.toolsDir,
      }).skills.map((s) => s.name),
    );
    const made = harvestCase(trace, task, {
      ...(typeof input.name === 'string' && input.name.trim() !== ''
        ? { name: input.name.trim() }
        : {}),
      skillNames,
    });
    const existing = loadEvalCases(config.evalsDir).find((c) => c.name === made.name);
    if (existing !== undefined) {
      throw new HarnessError(
        'control.conflict',
        `用例名 "${made.name}" 已被 ${rel(config, existing.path)} 占用`,
      );
    }
    const file = caseFile(config, made.name);
    if (existsSync(file)) throw new HarnessError('control.conflict', `${rel(config, file)} 已存在`);
    mkdirSync(config.evalsDir, { recursive: true });
    writeFileSync(file, made.text, { encoding: 'utf8', flag: 'wx' });
    return { name: made.name, file: rel(config, file), summary: made.summary, text: made.text };
  });
}

export function promoteOnWeb(
  config: HarnessConfig,
  name: string,
): { from: string; to: string; phase: number } {
  if (name.trim() === '') throw new HarnessError('control.invalid', '需要草稿名');
  return withRsiLock(config, 'web case promote', () => {
    try {
      const r = promoteDraft(config, name.trim());
      return { from: rel(config, r.from), to: rel(config, r.to), phase: r.phase };
    } catch (e) {
      if (e instanceof HarnessError && e.code === 'rsi.no_signal') {
        throw new HarnessError('control.not_found', e.message);
      }
      throw e;
    }
  });
}
