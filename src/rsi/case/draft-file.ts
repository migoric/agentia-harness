import { existsSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { HarnessConfig } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import { loadEvalCases } from '../../evals/case/load.js';
import type { EvalCase, EvalExpect } from '../../evals/types.js';
import { atomicWrite } from '../../util/atomic.js';
import type { DraftBlame, DraftStability, RunReading } from './draft.js';

/**
 * 草稿的**形态**：渲染、断言并集、读写、提升。
 *
 * 与 `case/draft.ts`（起草与判定）分开的理由不只是行数，是读者不同：那边回答
 * 「这条断言该不该被采纳」，这边回答「一份草稿长什么样、放在哪、怎么进判定集」。
 * 混在一起时，「提升一个文件」只能靠读完整条编排才看得懂。
 */

/** 草稿目录 —— `evals/` 下但没有 `CASE.md`，所以 `loadEvalCases` 扫不到它 */
export function draftsDir(config: HarnessConfig): string {
  return join(config.evalsDir, '_drafts');
}

export interface Sidecar {
  readonly case: string;
  readonly status: 'verified' | 'rejected';
  readonly note: string;
  /**
   * 被拒时问题在哪一侧。落盘的理由：`rsi case list` 要能一眼分开
   * 「这份草稿写坏了」与「这次修复还没站稳」，否则人只会去改断言。
   */
  readonly blame?: DraftBlame | undefined;
  /** 绿跑的稳定度：`flaky` = 同一份资产跑出了不同结果，重跑可能就绿 */
  readonly stability?: DraftStability | undefined;
  readonly from: string;
  readonly target: string;
  readonly assertions: readonly string[];
  /**
   * 这一批断言按类型的分布（`contains: 3, effects: 1` 这种）。
   *
   * 存在的理由：起草人最容易学会的写法是 `expect_contains`，而它恰好是判别力最弱的一种
   * （时序/状态类失败根本测不出来）。分布不能否决什么，但它让「这一批是不是只会写
   * contains」在 `rsi case list` 里一眼可见 —— 看不见的东西不会被修。
   */
  readonly assertionKinds?: Readonly<Record<string, number>> | undefined;
  readonly rationale: string;
  readonly red: RunReading;
  readonly green: RunReading;
  readonly at: string;
}

/**
 * 断言并集 —— 原断言一条都不能丢。
 *
 * 丢了的后果不是「少测一点」，而是**这条用例从「弱但有效」变成「只测新加的那条」**：
 * 原来抓 A，现在只抓 B，A 从这里开始无人看守，而账本上写着「断言增强了」。
 */
export function mergeAssertions(
  base: EvalExpect,
  extra: readonly string[],
): Record<string, readonly string[]> {
  const out: Record<string, readonly string[]> = assertionsOf(base);
  for (const line of extra) {
    const colon = line.indexOf(':');
    if (colon === -1) {
      throw new HarnessError('eval.invalid', `断言 "${line}" 没有冒号 —— 应为 expect_xxx: 值`);
    }
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (value === '') throw new HarnessError('eval.invalid', `断言 "${line}" 的值为空`);
    const prev = out[key] ?? [];
    if (prev.includes(value)) continue;
    // `expect_matches` 是标量，但模型经常把「这些说法任一即可」写成两条 —— 合并成一条
    // OR 正则，而不是整份草稿作废（2026-12-02 rsi-ledger 上就是这样丢掉一轮的）。
    // 合并只会更宽松；判别力下降由红绿双跑兜底（红跑也过 ⇒ powerless 被拒）。
    if (key === 'expect_matches' && prev.length > 0) {
      out[key] = [`(?:${prev[0] ?? ''})|(?:${value})`];
      continue;
    }
    // 其余标量键只允许一个值：`expect_ok` 写两个会让加载器报「应为标量」
    if (key === 'expect_ok' && prev.length > 0) {
      throw new HarnessError(
        'eval.invalid',
        `起草结果里有两条 ${key} —— 它是标量字段，一条用例只能有一个`,
      );
    }
    out[key] = [...prev, value];
  }
  return out;
}

/**
 * `EvalExpect` → 文件里的键值（与加载器同源；不认识的字段宁可炸也不静默丢）。
 *
 * 导出是给去重用的（`case/draft-cover.ts` 比对「这条断言是不是已经写在用例里」）——
 * 两处各写一份「EvalExpect 长什么样」的话，断言多一个字段时去重会静默漏掉它。
 */
export function assertionsOf(expect: EvalExpect): Record<string, readonly string[]> {
  const out: Record<string, readonly string[]> = {};
  const put = (key: string, values: readonly string[]): void => {
    if (values.length > 0) out[key] = values;
  };
  put('expect_contains', expect.contains ?? []);
  put('expect_not_contains', expect.notContains ?? []);
  put('expect_matches', expect.matches === undefined ? [] : [expect.matches]);
  put('expect_not_matches', expect.notMatches ?? []);
  put('expect_tools', expect.tools ?? []);
  // 冒号而不是等号：加载器写的是「工具名:非负整数」，等号格式会在解析期整份拒掉。
  // 0.8.1 修的是**提示词**里的这一处，渲染侧漏了 —— 带计数的草稿因此必然加载失败。
  put(
    'expect_tool_counts',
    Object.entries(expect.toolCounts ?? {}).map(([k, v]) => `${k}:${v}`),
  );
  put(
    'expect_tool_args',
    (expect.toolArgs ?? []).map((a) => `${a.tool}:${a.substring}`),
  );
  put(
    'expect_effects',
    (expect.effects ?? []).map((a) => `${a.path}=${String(a.value)}`),
  );
  put('expect_skills', expect.skills ?? []);
  put('expect_stop', expect.stop ?? []);
  put('expect_ok', expect.ok === undefined ? [] : [String(expect.ok)]);
  return out;
}

/**
 * 渲染一份草稿用例。
 *
 * `split: false` 用于红绿双跑（那时它只是**一组新断言**，判别力必须由它们自己成立）；
 * `split: true` 是 promote 后的形态：并集断言 + `split: holdout` + 批次号。
 * 两次渲染共用这一处，否则「跑的那份」与「留下来的那份」会悄悄不是同一个东西。
 */
export function renderDraft(
  base: EvalCase,
  extra: readonly string[],
  mode: { split: false } | { split: true; phase?: number },
): string {
  const name = `${base.name}--strict`;
  /*
   * strict 这一路**只含新断言**，刻意不继承原断言：绿跑验的是「新断言自己能不能
   * 区分修前修后」。继承原断言会让这句判断失效 —— 原用例本来就绿，新断言写得再烂
   * 也会跟着绿；红跑同理（原断言本来就红）。判别力必须由新断言独立成立。
   *
   * 代价是 omission 类必须**自己写出** `expect_effects`：那是这类失败的定义，
   * 而它没能从原用例继承。所以提示词与 `draft-shape` 的校验都盯着这一条
   * （少写它 ⇒ 整份拒，理由说清「世界没变」测不出来）。
   */
  const assertions = mode.split ? mergeAssertions(base.expect, extra) : mergeAssertions({}, extra);
  const head: string[] = ['---', `name: ${name}`];
  /*
   * 世界初值必须跟着草稿走（`seed`）。漏了它的后果是**静默的**：绿跑时世界是空的，
   * 模型查不到任何数据 → 它连该调的工具都调不出来 → 「修复后仍然失败」，于是
   * 一条本来对的断言被判成「写过头」扔掉。而 `expect_effects` / `omission` 这类
   * 判据恰恰全都依赖初值 —— 少了它，最该被长出来的那类判据永远起草不出来。
   *
   * 写块数组而不是行内数组：`seed` 的值里可能有逗号（`msg=a, b`），行内数组会被
   * 逗号切碎；`list()` 两种都收，块数组没有这个歧义。
   */
  if (base.seed !== undefined && base.seed.length > 0) {
    head.push('seed:', ...base.seed.map((a) => `  - ${a.path}=${String(a.value)}`));
  }
  if (mode.split) {
    // 批次号**不在这里定**：起草与提升之间可能隔很久，那时「下一批」早换了人用
    // （另一份草稿先被提升、并在一轮里被用掉）。提升时再写（见 `promoteDraft` / H-4）
    head.push('split: holdout');
    if (mode.phase !== undefined) head.push(`phase: ${mode.phase}`);
    if (base.route !== undefined) head.push(`route: ${base.route}`);
    if (base.tags !== undefined && base.tags.length > 0) {
      head.push(`tags: [${base.tags.join(', ')}]`);
    }
    if (base.memoryKeys !== undefined && base.memoryKeys.length > 0) {
      head.push(`memory_keys: [${base.memoryKeys.join(', ')}]`);
    }
  }
  // 参数化模板（C2）：草稿住在 `_drafts/` 下，而 CSV 在模板旁边 —— 照抄模板里的相对
  // 路径会从草稿目录解析、指向一个不存在的文件。先写绝对路径；`promoteDraft` 把文件
  // 搬进 `evals/` 时会改回相对写法（那份是要进仓库的，不该带本机绝对路径）。
  // `dataset` 按名字引用仓库级资产，草稿与正式用例按同一路径解析，照写名字即可
  if (base.dataset !== undefined) {
    head.push(`dataset: ${base.dataset}`);
  } else if (base.variants !== undefined) {
    head.push(`variants: ${resolve(dirname(base.path), base.variants)}`);
  }
  for (const [key, values] of Object.entries(assertions)) {
    // 单值写标量、多值写块数组：行内数组按逗号切，而断言值里常有逗号
    if (values.length === 1) head.push(`${key}: ${values[0]}`);
    else head.push(`${key}:`, ...values.map((v) => `  - ${v}`));
  }
  head.push('---', '');
  const turns =
    base.followUps === undefined ? [] : base.followUps.flatMap((t) => ['', '<!-- turn -->', '', t]);
  return `${[...head, base.task, ...turns].join('\n')}\n`;
}

/**
 * 给一份已渲染的草稿补上批次号（H-4）。
 *
 * 只在**提升**那一刻算：起草时算出来的号，放到半天后可能已经被别的草稿用掉了，
 * 于是新用例挂着一个「已经消耗过」的批号 —— 表现是它从此不参与验证，而批次数
 * 还会提前见底。写成纯文本改写（而不是重新渲染）是为了不动断言与正文：
 * 提升这一步只该改这一个字段。
 */
export function stampPhase(text: string, phase: number): string {
  const lines = text.split('\n');
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
  if (end === -1) return text;
  const head = lines.slice(0, end);
  const at = head.findIndex((l) => /^phase\s*:/.test(l));
  if (at !== -1) {
    lines[at] = `phase: ${phase}`;
    return lines.join('\n');
  }
  const splitAt = head.findIndex((l) => /^split\s*:/.test(l));
  lines.splice(splitAt === -1 ? end : splitAt + 1, 0, `phase: ${phase}`);
  return lines.join('\n');
}

/** 下一批留出集的批次号 —— 已用到的最大 phase + 1（没有分期就从 1 开始） */
export function nextPhase(config: HarnessConfig): number {
  const phases = loadEvalCases(config.evalsDir)
    .map((c) => c.phase)
    .filter((p): p is number => p !== undefined);
  return phases.length === 0 ? 1 : Math.max(...phases) + 1;
}

export function sidecarPath(mdPath: string): string {
  return mdPath.replace(/\.md$/, '.json');
}

export function writeSidecar(mdPath: string, data: Sidecar): void {
  atomicWrite(sidecarPath(mdPath), `${JSON.stringify(data, null, 2)}\n`);
}

export interface DraftEntry {
  readonly path: string;
  readonly case: string;
  readonly status: string;
  readonly note: string;
  /** 被拒时的归因（老 sidecar 没有这个字段 ⇒ 缺席，不是「无问题」） */
  readonly blame?: DraftBlame | undefined;
  readonly stability?: DraftStability | undefined;
  readonly assertions: readonly string[];
  readonly assertionKinds?: Readonly<Record<string, number>> | undefined;
}

/** `rsi case list` —— 读目录而不是读索引：索引会与文件脱节，而这里只有几十个文件 */
export function listDrafts(config: HarnessConfig): DraftEntry[] {
  const dir = draftsDir(config);
  if (!existsSync(dir)) return [];
  const out: DraftEntry[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.md')) continue;
    const md = join(dir, name);
    const side = sidecarPath(md);
    if (!existsSync(side)) continue;
    const data = JSON.parse(readFileSync(side, 'utf8')) as Sidecar;
    out.push({
      path: md,
      case: data.case,
      status: data.status,
      note: data.note,
      ...(data.blame === undefined ? {} : { blame: data.blame }),
      ...(data.stability === undefined ? {} : { stability: data.stability }),
      assertions: data.assertions,
      ...(data.assertionKinds !== undefined ? { assertionKinds: data.assertionKinds } : {}),
    });
  }
  return out;
}

export interface PromoteResult {
  readonly from: string;
  readonly to: string;
  readonly phase: number;
}

/**
 * 提升一份草稿：`_drafts/<name>.md` → `evals/<name>.md`，删掉 sidecar。
 *
 * 只认 `verified`。promote 不做「再验一次」：红绿是起草当时的事实，重验要再花两遍
 * 评测钱，而它用的是**同一份**资产 —— 只会得到同一个结论。
 */
export function promoteDraft(config: HarnessConfig, name: string): PromoteResult {
  const dir = draftsDir(config);
  const from = join(dir, `${name}.md`);
  if (!existsSync(from)) {
    const have = listDrafts(config).map((d) => d.case);
    throw new HarnessError(
      'rsi.no_signal',
      `没有草稿 "${name}"（现有：${have.length === 0 ? '无' : have.join(', ')}）`,
    );
  }
  const side = sidecarPath(from);
  if (!existsSync(side)) {
    throw new HarnessError('rsi.no_signal', `${name} 没有 sidecar —— 不知道它验过没有，拒绝提升`);
  }
  const data = JSON.parse(readFileSync(side, 'utf8')) as Sidecar;
  if (data.status !== 'verified') {
    throw new HarnessError(
      'rsi.gate_blocked',
      `${name} 没通过红绿双跑（${data.note}）—— 只有 verified 的草稿能进留出集`,
    );
  }
  const to = join(config.evalsDir, `${name}.md`);
  if (existsSync(to)) {
    throw new HarnessError('eval.invalid', `evals/${name}.md 已存在 —— 提升会覆盖它，拒绝`);
  }
  // 批次号在**这里**分配（H-4）：起草时写死的号，等到提升时可能已经被用掉了
  const phase = nextPhase(config);
  // 参数化草稿的 `variants` 是绝对路径（起草时从 `_drafts/` 解析不了相对的 CSV），
  // 提升时改回相对 `evals/` 的写法 —— 这一份文件会进仓库，不能带本机路径
  atomicWrite(
    from,
    relativizeVariants(stampPhase(readFileSync(from, 'utf8'), phase), config.evalsDir),
  );
  renameSync(from, to);
  rmSync(side, { force: true });
  return { from, to, phase };
}

/** 把 frontmatter 里的绝对 `variants` 改成相对 `evals/` 的写法（其余行原样） */
function relativizeVariants(text: string, evalsDir: string): string {
  return text
    .split('\n')
    .map((line) => {
      const m = /^variants\s*:\s*(\S.*?)\s*$/.exec(line);
      if (m === null || m[1] === undefined || !isAbsolute(m[1])) return line;
      return `variants: ${relative(evalsDir, m[1])}`;
    })
    .join('\n');
}
