import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { HarnessError } from '../../errors.js';
import { list, parseFrontmatter, scalar } from '../../util/frontmatter.js';
import { readRubric } from '../judge/judge.js';
import type { EvalCase, EvalExpect } from '../types.js';
import { DATASET_NAME_RE, datasetsDirForCase } from './dataset.js';
import { expandCase } from './expand.js';
import {
  assignmentsOf,
  judgeGateOf,
  judgeMinOf,
  parseArgs,
  parseCounts,
  phaseOf,
  positive,
  routeOf,
  splitTurns,
  stopReasonsOf,
  tagsOf,
} from './load-fields.js';
import { readMemorySeed } from './memory-seed.js';

/** 用例 frontmatter 白名单：多写一个断言键就静默少一道门，比配置拼错更难发现 */
const CASE_KEYS: readonly string[] = [
  'name',
  'split',
  'phase',
  'route',
  'memory_keys',
  'memory_seed',
  'tags',
  'expect_contains',
  'expect_not_contains',
  'expect_tools',
  'expect_tool_counts',
  'expect_tool_args',
  'expect_skills',
  'expect_matches',
  'expect_not_matches',
  'expect_ok',
  'expect_stop',
  'expect_max_tokens',
  'expect_max_iterations',
  'expect_max_duration_ms',
  'expect_effects',
  'seed',
  'variants',
  'dataset',
  'judge',
  'judge_min',
  'judge_gate',
];

/**
 * 加载 `evals/` —— 一个文件一个用例，Markdown。
 *
 * ```md
 * ---
 * name: triage-basic
 * expect_tools: [repo_triage]
 * expect_contains: 严重
 * expect_max_tokens: 20000
 * ---
 * 这个仓库的 issue #12 该交给谁？
 * ```
 *
 * 多轮用例用分隔符把后续轮次写在同一个正文里（首轮仍是第一段）：
 *
 * ```md
 * ---
 * name: fix-path
 * expect_contains: bar.c
 * ---
 * 先看下 foo.c 里的函数
 * <!-- turn -->
 * 不对，我要的是 bar.c
 * ```
 *
 * 用 Markdown 而不是 JSON：RSI 的提案会**生成**用例（从线上失败 trace 回流），
 * md 让 diff 可读、也让人能直接改一个字重跑。正文就是 task。
 */
export function loadEvalCases(dir: string): EvalCase[] {
  if (!existsSync(dir)) return [];
  const files = collect(join(dir));
  const datasetsDir = join(dir, 'datasets');
  // 展开参数化用例：一条模板 × N 行 = N 条独立用例，下游看不到「模板」这个概念
  const cases = files.flatMap((f) => expandCase(parseCase(f), readText, datasetsDir));
  // 留出集不是「附加题」：全是 holdout 时没有优化信号，RSI 会拿着零条 train 失败
  // 去做归因，然后声称「没有失败无需改进」。这是配置错，必须在加载期炸。
  if (cases.length > 0 && cases.every((c) => c.split === 'holdout')) {
    throw new HarnessError(
      'eval.invalid',
      `evals 全被标成 split: holdout —— 至少要留一条 train 用例供 RSI 归因与提案`,
    );
  }
  const seen = new Map<string, string>();
  for (const c of cases) {
    const prev = seen.get(c.name);
    if (prev !== undefined) {
      throw new HarnessError('eval.invalid', `用例重名 "${c.name}"：${prev} 与 ${c.path}`);
    }
    seen.set(c.name, c.path);
  }
  return cases.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * 只读一个文件 —— `rsi case draft` 用。
 *
 * 草稿落在 `evals/_drafts/`（不是 `evals/`），加载器扫不到它；而红/绿双跑必须先把
 * 它当成一条**正式用例**判定（同一个解析器、同一套断言校验）。少走这一步的后果是
 * 「草稿能写、跑起来才发现 expect_matches 是坏正则」。
 */
export function loadCaseFile(path: string): EvalCase {
  return parseCase(path);
}

/**
 * 读一个文件并**展开参数化** —— 起草一份 `variants` 草稿时用。
 *
 * 与 `loadCaseFile` 分开而不是让它多一个参数：绝大多数调用方要的是「一条用例」，
 * 而展开后会变成 N 条（名字带主键）。把两种形状塞进一个函数，调用方就得记「这次
 * 拿到的是模板还是行」，而那正是这个仓最不想让下游知道的事。
 */
export function loadCaseFileExpanded(path: string, datasetsDir?: string): EvalCase[] {
  return expandCase(parseCase(path), readText, datasetsDir ?? datasetsDirForCase(path));
}

/** 校验一段用例文本（不写盘）：path 用目标路径，相对引用（memory_seed / judge / variants）才解析得对 */
export function loadCaseText(text: string, path: string): EvalCase {
  return parseCaseText(text, path);
}

export function loadCaseTextExpanded(text: string, path: string, datasetsDir?: string): EvalCase[] {
  return expandCase(parseCaseText(text, path), readText, datasetsDir ?? datasetsDirForCase(path));
}

/** 一目录一用例，或直接 `<name>.md`（与资产同一套布局口径） */ function collect(
  dir: string,
): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith('.')) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      const entry = join(full, 'CASE.md');
      if (existsSync(entry)) out.push(entry);
      continue;
    }
    if (name.endsWith('.md')) out.push(full);
  }
  return out;
}

function parseCase(path: string): EvalCase {
  return parseCaseText(readFileSync(path, 'utf8'), path);
}

function parseCaseText(text: string, path: string): EvalCase {
  const fm = parseFrontmatter(text, path);
  for (const key of Object.keys(fm.data)) {
    if (!CASE_KEYS.includes(key)) {
      throw new HarnessError(
        'eval.invalid',
        `${path}: 不认识的用例字段 "${key}"（只认 ${CASE_KEYS.join(' / ')}）—— 拼错的断言会被静默丢掉`,
      );
    }
  }
  const name = scalar(fm, 'name', path) ?? path.replace(/.*\//, '').replace(/\.md$/, '');
  const split = scalar(fm, 'split', path);
  if (split !== undefined && split !== 'train' && split !== 'holdout') {
    throw new HarnessError(
      'eval.invalid',
      `${path}: split 只能是 train / holdout（收到 "${split}"）—— 拼错会让用例静默混进 train，留出集就此失效`,
    );
  }
  const phase = phaseOf(scalar(fm, 'phase', path), split, path);
  const { task, followUps } = splitTurns(fm.body, path);
  // 记忆键：空列表等于没写（不接记忆）—— 「写了空数组」与「没写」是同一件事，
  // 硬要区分只会让指纹多一个永远为空的字段。
  //
  // 这里与 `caseSetFingerprint` 各挡一次是**刻意**的双保险，不是重复：这一处管
  // 「从 Markdown 读进来」的那条路，那一处管「调用方手写 EvalCase」的那条路。
  // 只在其中一处挡，另一条路就会悄悄给指纹塞个空字段（变异测试在这里不会红，
  // 就是因为另一层还挡着 —— 记下来，免得下次有人以为它是死代码删掉）。
  const memoryKeysRaw = list(fm, 'memory_keys');
  const memoryKeys = memoryKeysRaw.filter((k) => k.trim() !== '');
  // 记忆种子：`memory_seed: memory.json`（相对用例文件）。写了种子而没写 `memory_keys`
  // 时，水合的键就是种子的顶层键 —— 「种了一条记忆却忘了声明水合」等于没写。
  // 两道都写时以显式声明为准，并校验种子里确实有那几个键（见 readMemorySeed）。
  const memorySeedFile = scalar(fm, 'memory_seed', path);
  const memorySeed =
    memorySeedFile === undefined || memorySeedFile.trim() === ''
      ? undefined
      : readMemorySeed(resolve(dirname(path), memorySeedFile.trim()), memoryKeys, path);
  const hydratedKeys = memorySeed === undefined ? memoryKeys : memorySeed.keys;
  const tags = tagsOf(list(fm, 'tags'), path);

  const contains = list(fm, 'expect_contains');
  const notContains = list(fm, 'expect_not_contains');
  const tools = list(fm, 'expect_tools');
  const toolCountsRaw = list(fm, 'expect_tool_counts');
  const toolArgsRaw = list(fm, 'expect_tool_args');
  const skills = list(fm, 'expect_skills');
  const matches = scalar(fm, 'expect_matches', path);
  const notMatches = list(fm, 'expect_not_matches');
  const ok = scalar(fm, 'expect_ok', path);
  const stop = stopReasonsOf(list(fm, 'expect_stop'), path);
  const route = routeOf(scalar(fm, 'route', path), path);
  const maxTokens = scalar(fm, 'expect_max_tokens', path);
  const maxIterations = scalar(fm, 'expect_max_iterations', path);
  const maxDuration = scalar(fm, 'expect_max_duration_ms', path);
  const seed = assignmentsOf(list(fm, 'seed'), `${path}: seed`);
  const effects = assignmentsOf(list(fm, 'expect_effects'), `${path}: expect_effects`);
  const variants = scalar(fm, 'variants', path);
  const datasetRaw = scalar(fm, 'dataset', path);
  const dataset =
    datasetRaw === undefined || datasetRaw.trim() === '' ? undefined : datasetRaw.trim();
  if (dataset !== undefined) {
    if (!DATASET_NAME_RE.test(dataset)) {
      throw new HarnessError(
        'eval.invalid',
        `${path}: dataset 只能是 evals/datasets/ 下的数据集名（字母/数字/下划线/连字符；收到 "${dataset}"）`,
      );
    }
    if (variants !== undefined && variants.trim() !== '') {
      throw new HarnessError(
        'eval.invalid',
        `${path}: variants 与 dataset 只能写一个 —— 两条数据源不知道按哪个展开`,
      );
    }
  }
  const judgeFile = scalar(fm, 'judge', path);
  const judgeRubric =
    judgeFile === undefined || judgeFile.trim() === ''
      ? undefined
      : readRubric(resolve(dirname(path), judgeFile.trim()), path);
  const judgeMin = judgeMinOf(scalar(fm, 'judge_min', path), judgeRubric !== undefined, path);
  const judgeGate = judgeGateOf(scalar(fm, 'judge_gate', path), judgeRubric !== undefined, path);

  if (ok !== undefined && ok !== 'true' && ok !== 'false') {
    throw new HarnessError('eval.invalid', `${path}: expect_ok 只能是 true/false`);
  }
  // 两个都写只会有两种解释（stop 覆盖 ok？还是两者取交？），而两种解释都能写出
  // 「我以为是 A，跑出来是 B」的用例。`expect_stop` 已经能表达成功（写 end_turn）
  // 与失败（写 error / max_tokens），没有留 ok 的必要。
  if (ok !== undefined && stop.length > 0) {
    throw new HarnessError(
      'eval.invalid',
      `${path}: expect_ok 与 expect_stop 不能同时写 —— expect_stop 已覆盖成功与失败` +
        '（期望成功就写 end_turn），再写一个 ok 只会有两种解释',
    );
  }
  const maxTokensNum = positive(maxTokens, `${path}: expect_max_tokens`);
  const maxIterationsNum = positive(maxIterations, `${path}: expect_max_iterations`);
  const maxDurationNum = positive(maxDuration, `${path}: expect_max_duration_ms`);
  const toolCounts = parseCounts(toolCountsRaw, path);
  const toolArgs = parseArgs(toolArgsRaw, path);

  // 同一串既要求出现又要求不出现 ⇒ 这条用例永远失败，是写错了而不是「严格」
  for (const s of contains) {
    if (notContains.includes(s)) {
      throw new HarnessError(
        'eval.invalid',
        `${path}: "${s}" 同时出现在 expect_contains 与 expect_not_contains`,
      );
    }
  }

  // 正则在加载期编译：`check()` 里才 new RegExp 的话，坏正则会让**用例跑到一半**
  // 抛异常，而不是在评测开始前以 eval.invalid（退出码 2）响亮失败。
  if (matches !== undefined) {
    try {
      new RegExp(matches);
    } catch (e) {
      throw new HarnessError('eval.invalid', `${path}: expect_matches 不是合法正则: ${matches}`, e);
    }
  }
  // 反向正则同样在加载期编译：写错一条不该等跑到那一步才发现 —— 而更糟的是
  // 「正则写错了但它不匹配任何东西」，那种用例会**永远通过**（假绿）。
  for (const m of notMatches) {
    try {
      new RegExp(m);
    } catch (e) {
      throw new HarnessError(
        'eval.invalid',
        `${path}: expect_not_matches 里的 ${JSON.stringify(m)} 不是合法正则` +
          '（行内数组里每条不能含逗号 —— 量词 `{2,3}` 请写成 `[^,]{2,3}` 或改用单条写法）',
        e,
      );
    }
  }
  // 同一条正则既要求匹配又要求不匹配 ⇒ 永远失败，是写错了而不是「严格」
  for (const m of notMatches) {
    if (m === matches) {
      throw new HarnessError(
        'eval.invalid',
        `${path}: ${JSON.stringify(m)} 同时出现在 expect_matches 与 expect_not_matches`,
      );
    }
  }

  const expect: EvalExpect = {
    ...(contains.length > 0 ? { contains } : {}),
    ...(notContains.length > 0 ? { notContains } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(Object.keys(toolCounts).length > 0 ? { toolCounts } : {}),
    ...(toolArgs.length > 0 ? { toolArgs } : {}),
    ...(skills.length > 0 ? { skills } : {}),
    ...(matches !== undefined ? { matches } : {}),
    ...(notMatches.length > 0 ? { notMatches } : {}),
    ...(ok !== undefined ? { ok: ok === 'true' } : {}),
    ...(stop.length > 0 ? { stop } : {}),
    ...(maxTokensNum !== undefined ? { maxTokens: maxTokensNum } : {}),
    ...(maxIterationsNum !== undefined ? { maxIterations: maxIterationsNum } : {}),
    ...(maxDurationNum !== undefined ? { maxDurationMs: maxDurationNum } : {}),
    ...(effects.length > 0 ? { effects } : {}),
  };
  if (Object.keys(expect).length === 0 && judgeGate !== true) {
    throw new HarnessError(
      'eval.invalid',
      `${path}: 没有任何断言 —— 一条永远通过的用例对 RSI 是负资产（它会掩盖回归）。` +
        '唯一的例外是判官参与判定（judge_gate: true）：那时清单本身就是断言',
    );
  }

  return {
    name,
    task,
    ...(followUps.length > 0 ? { followUps } : {}),
    expect,
    ...(split !== undefined ? { split } : {}),
    ...(phase !== undefined ? { phase } : {}),
    ...(route !== undefined ? { route } : {}),
    ...(hydratedKeys.length > 0 ? { memoryKeys: hydratedKeys } : {}),
    ...(memorySeed === undefined ? {} : { memorySeed: memorySeed.values }),
    ...(tags.length > 0 ? { tags } : {}),
    ...(seed.length > 0 ? { seed } : {}),
    ...(variants !== undefined && variants.trim() !== '' ? { variants: variants.trim() } : {}),
    ...(dataset !== undefined ? { dataset } : {}),
    ...(judgeRubric === undefined ? {} : { judgeRubric }),
    ...(judgeMin === undefined ? {} : { judgeMin }),
    ...(judgeGate === undefined ? {} : { judgeGate }),
    path,
  };
}

/** 读 `variants` 指向的 CSV（相对路径由 `expandVariants` 自己拼） */
function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    throw new HarnessError('eval.invalid', `读不到 variants 文件: ${path}`);
  }
}

export { TURN_SEPARATOR } from './load-fields.js';
