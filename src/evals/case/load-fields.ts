/**
 * 用例字段的解析器 —— 从 `load.ts` 拆出来的那一半。
 *
 * 那边管「一个文件读成一条用例」，这里管「一个字段读成什么值」。切开是行数上限
 * 逼出来的，但两边的坏法确实不同：那边错一条是整份评测集加载失败，这边错一个
 * 字段是某类断言静默失效 —— 后者更贵，所以它值得单独一个文件、单独被读。
 *
 * 全部在加载期炸（`eval.invalid`，退出码 2）。共同理由是同一个：这些字段写错的
 * 症状都是**静默**——断言少一道门、分片少一个域、留出集少一批，而报告看起来正常。
 */

import { HarnessError } from '../../errors.js';
import { isStopReason, STOP_REASONS, type StopReason } from '../../run/trace/stop-reason.js';
import { readAssignment } from '../../util/kv.js';
import type { Assignment, ToolArgExpect } from '../types.js';

/**
 * 多轮用例的轮次分隔符 —— 正文里单独一行写成 `<!-- turn -->`。
 *
 * 为什么不用 frontmatter 数组：轮次正文是**给模型的话**，里面天然会带引号、冒号、
 * `#`（看起来像注释）、甚至 `---`（markdown 分隔线）。塞进我们那个刻意做小的 YAML
 * 子集只会让「写一个带 # 的追问」变成解析失败。一行 HTML 注释不会出现在人话里，
 * 而且对 diff / grep 都友好。
 */
export const TURN_SEPARATOR = '<!-- turn -->';

const TURN_LINE = /^[ \t]*<!--\s*turn\s*-->[ \t]*\r?$/m;

/**
 * 期望派遣目标（frontmatter `route`）。
 *
 * 只做两件事：去掉首尾空白、拒绝多值。**刻意不校验「这个 agent 存不存在」** ——
 * 加载期只拿到用例，资产集合是另一条装配线（`discoverAssets`），在这里再读一遍
 * 磁盘会让「用例集」与「资产集」互相绑死，而 RSI 恰恰要在资产变化后重跑同一批
 * 用例。写错名字的表现是 `routeAccuracy` 掉到 0 并在报告里给出「期望 X 实到 Y」，
 * 那比 eval.invalid 更有信息量：它说明**路由真的错了**，而不是文件名写错。
 */
export function routeOf(raw: string | undefined, path: string): string | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim();
  // 逗号/空白分隔的多值没有确定语义：算 0.5 个命中还是算失败？两种都能自圆其说，
  // 所以直接拒绝，逼调用方拆成两条用例（一条一个期望）
  if (v === '' || /[\s,]/.test(v)) {
    throw new HarnessError(
      'eval.invalid',
      `${path}: route 只能是一个 agent 名（收到 "${raw}"）—— 要测两条路由请拆成两条用例`,
    );
  }
  return v;
}

/**
 * 留出集分批号（`phase`）。
 *
 * 三条都在加载期炸，因为它们都有一个共同的坏症状：**静默**。
 * - 写成 `phase: 一` / `phase: 0` / `phase: 1.5`：要么整批被跳过（于是留出集少一批，
 *   你会以为还有 3 批可验），要么每次都是同一批；
 * - 写在 train 用例上：`phase` 被无声忽略，人以为自己在分期，其实留出集只有一批；
 * - 不写：老工程照旧（整份留出集 = 一批），行为不变。
 */
export function phaseOf(
  raw: string | undefined,
  split: string | undefined,
  path: string,
): number | undefined {
  if (raw === undefined) return undefined;
  if (split !== 'holdout') {
    throw new HarnessError(
      'eval.invalid',
      `${path}: phase 只对 split: holdout 的用例有意义（这条是 ${split ?? 'train'}）—— ` +
        '写在 train 上不会报错但也不会生效，人却会以为留出集已经分了批',
    );
  }
  if (!/^[1-9]\d*$/.test(raw.trim())) {
    throw new HarnessError(
      'eval.invalid',
      `${path}: phase 必须是正整数（收到 "${raw}"）—— 留出集批次号从 1 开始，` +
        '写错会让这一批静默消失或与别的批合并',
    );
  }
  return Number(raw.trim());
}

/**
 * 把正文切成轮次。
 *
 * 空段一律拒绝：`<!-- turn -->` 后面忘了写内容，跑起来会变成「发一条空消息」——
 * 那在真实会话里根本不存在，测出来的东西也就不是用户会遇到的问题。
 */
export function splitTurns(body: string, path: string): { task: string; followUps: string[] } {
  const segments = body.split(TURN_LINE).map((s) => s.trim());
  const empty = segments.indexOf('');
  if (empty !== -1) {
    throw new HarnessError(
      'eval.invalid',
      `${path}: 第 ${empty + 1} 段轮次是空的（多轮用例用 "${TURN_SEPARATOR}" 分行，每段都必须有内容）`,
    );
  }
  const [first = '', ...rest] = segments;
  return { task: first, followUps: rest };
}

export function positive(raw: string | undefined, label: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new HarnessError('eval.invalid', `${label} 应为正数（收到 "${raw}"）`);
  }
  return n;
}

/** `expect_tool_counts: [read:2, grep:1]` —— 只切第一个冒号，工具名本身不含冒号 */
export function parseCounts(raw: readonly string[], path: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of raw) {
    const colon = item.indexOf(':');
    const tool = (colon < 0 ? item : item.slice(0, colon)).trim();
    const count = colon < 0 ? '' : item.slice(colon + 1).trim();
    // `0` 是合法的：**「一次都没调」是最重要的一类断言** —— 越权退款、不该读的表、
    // 不该发的邮件全靠它。此前这里要求「正整数」，于是「不该调」根本写不出来，
    // 只能靠人眼看输出。判据缺一档，比判错更危险（判错会响，缺档不会）。
    // 非数字仍然拒绝：`issue_refund: none` 会被静默当成「不管」，那不是严格。
    if (tool === '' || !/^\d+$/.test(count)) {
      throw new HarnessError(
        'eval.invalid',
        `${path}: expect_tool_counts 的 "${item}" 格式不对，应为 "工具名:非负整数"` +
          '（写 0 表示「一次都不该调」，这是合法且常用的一档）',
      );
    }
    if (out[tool] !== undefined) {
      throw new HarnessError(
        'eval.invalid',
        `${path}: expect_tool_counts 重复声明 "${tool}" —— 要么写成一个数，要么是写错了`,
      );
    }
    out[tool] = Number(count);
  }
  return out;
}

/** `expect_tool_args: [read:foo.c]` —— 子串里可以有冒号，但 frontmatter 行内数组不含逗号 */
export function parseArgs(raw: readonly string[], path: string): ToolArgExpect[] {
  const out: ToolArgExpect[] = [];
  for (const item of raw) {
    const colon = item.indexOf(':');
    const tool = (colon < 0 ? item : item.slice(0, colon)).trim();
    const substring = colon < 0 ? '' : item.slice(colon + 1).trim();
    if (tool === '' || substring === '') {
      throw new HarnessError(
        'eval.invalid',
        `${path}: expect_tool_args 的 "${item}" 格式不对，应为 "工具名:入参子串"`,
      );
    }
    out.push({ tool, substring });
  }
  return out;
}
/**
 * `path=value` 列表（`seed` 与 `expect_effects` 共用）。
 *
 * 值里**不能有逗号**：frontmatter 的行内数组按逗号切，写一句
 * `seed: msg=a, b` 会得到两条赋值，其中第二条的路径是 `b` —— 而这个错误
 * 在加载期被 `readAssignment` 抓不到（`b` 本身没有 `=`，会被判格式错）。
 */
export function assignmentsOf(raw: readonly string[], label: string): Assignment[] {
  return raw.map((item) => {
    // 不带方括号时 frontmatter **不切逗号**：`seed: a=1, b=2` 会变成一条的值
    // 「1, b=2」。不拦的话它会静默通过（值里确实有个逗号），而人以为自己写了
    // 两条独立的前置条件 —— 后一条从没生效过
    if (item.includes(',')) {
      throw new HarnessError(
        'eval.invalid',
        `${label}: "${item}" 里带逗号 —— 多条赋值要写成方括号数组：` +
          '[a=1, b=2]；不带方括号时整行只是**一条**',
      );
    }
    try {
      return readAssignment(item, label);
    } catch (e) {
      // 统一成 eval.invalid：util 层不该知道「用例」这个概念，但调用方要知道
      // 这是配置错（退出码 2）而不是运行期故障
      throw new HarnessError('eval.invalid', e instanceof Error ? e.message : String(e));
    }
  });
}

/**
 * 判官门槛（`judge_min`）：清单里「满足」的最低比例，0 < min ≤ 1。
 *
 * 没有 `judge` 却写它 ⇒ 报错。那是一个**永远不会生效**的设置，而人写它的时候
 * 以为自己已经在用判官了 —— 这类静默空转比配置错更难发现。
 */
export function judgeMinOf(
  raw: string | undefined,
  hasRubric: boolean,
  path: string,
): number | undefined {
  if (raw === undefined) return undefined;
  if (!hasRubric) {
    throw new HarnessError(
      'eval.invalid',
      `${path}: 写了 judge_min 但没有 judge —— 门槛没有可用的清单，这条设置不会生效`,
    );
  }
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n <= 0 || n > 1) {
    throw new HarnessError(
      'eval.invalid',
      `${path}: judge_min 应为 (0, 1] 之间的比例（收到 "${raw}"），如 0.8 = 五条里至少四条`,
    );
  }
  return n;
}

/**
 * 判官是否参与判定（`judge_gate`）。
 *
 * 缺省 `false`：判官默认只留读数。`true` 要求先过校准（`evals/judge-gold.json`），
 * 那条校验在 `runSuite` 的预检里做 —— 这里只管写法与「有没有清单」。
 */
export function judgeGateOf(
  raw: string | undefined,
  hasRubric: boolean,
  path: string,
): boolean | undefined {
  if (raw === undefined) return undefined;
  if (!hasRubric) {
    throw new HarnessError(
      'eval.invalid',
      `${path}: 写了 judge_gate 但没有 judge —— 没有清单就没有判官，这个开关什么也不做`,
    );
  }
  if (raw !== 'true' && raw !== 'false') {
    throw new HarnessError(
      'eval.invalid',
      `${path}: judge_gate 只能是 true / false（收到 "${raw}"）—— ` +
        '写成 yes / 1 会被当成 false，于是判官静默不参与判定',
    );
  }
  return raw === 'true';
}

/**
 * 业务域标签（frontmatter `tags: [after-sales, refund]`）。
 *
 * 三条在加载期炸，理由与 `phase` 相同 —— 它们的坏症状都是**静默**：
 * - 空标签：会变成一个看不见的分片（`slices` 里一个 `""` 的域），谁都读不懂；
 * - 重复标签：同一批用例会被数两遍，那个域的通过率凭空变成 2 倍权重；
 * - 逗号 / 引号：解析器用的是刻意做小的 YAML 子集，**引号不是转义符**。
 *   `tags: ["a,b"]` 会被裸切成两个标签 `"a` 与 `b"`；`tags: a, b`（忘了方括号）
 *   会变成一个名字叫 `a, b` 的标签。两种都长不成他想要的那个域。
 */
export function tagsOf(raw: readonly string[], path: string): string[] {
  const out: string[] = [];
  for (const item of raw) {
    const tag = item.trim();
    if (tag === '') {
      throw new HarnessError(
        'eval.invalid',
        `${path}: tags 里有空标签 —— 它会长成一个看不见的分片`,
      );
    }
    if (tag.includes(',')) {
      throw new HarnessError(
        'eval.invalid',
        `${path}: 标签 "${tag}" 里带逗号（多半是忘了写方括号）—— 一个标签里不能有逗号`,
      );
    }
    // 引号在这里不是转义符，只会变成标签名的一部分：`["a,b"]` 解析出来的是
    // `"a` 和 `b"` 两个标签，而写的人以为自己做成了「一个带逗号的标签」
    if (tag.includes('"') || tag.includes("'")) {
      throw new HarnessError(
        'eval.invalid',
        `${path}: 标签 ${tag} 带引号 —— frontmatter 不解析引号，引号会成为标签名的一部分。` +
          '要写多个标签就直接用逗号分隔，别给单个标签加引号',
      );
    }
    if (out.includes(tag)) {
      throw new HarnessError(
        'eval.invalid',
        `${path}: 标签 "${tag}" 重复 —— 重复的标签会让这个域在分片里被数两遍`,
      );
    }
    out.push(tag);
  }
  return out;
}

/**
 * `expect_stop` —— 期望这一轮怎么结束（`end_turn` / `suspended` / `error` …）。
 *
 * 为什么必须在加载期对齐词表：错拼（`suspend`、`end-turn`、`End_Turn`）如果被静默
 * 接受，这条用例**永远不通过**，而失败信息会写成「期望 suspend，实际 suspended」——
 * 错拼和真失败在同一行里长得几乎一样，是最难查的一类字段错误。这里当场炸，
 * 并把可选值一并印出来。
 *
 * 去重而不报错（与 `tagsOf` 相反）：`expect_stop` 是集合，写两遍同一个值只是啰嗦，
 * 不影响判定；标签重复则会让分片统计把同一个域数两遍。
 */
export function stopReasonsOf(raw: readonly string[], path: string): StopReason[] {
  const out: StopReason[] = [];
  for (const item of raw) {
    const value = item.trim();
    if (!isStopReason(value)) {
      throw new HarnessError(
        'eval.invalid',
        `${path}: expect_stop 里的 "${value}" 不是合法的收尾原因。可选：${STOP_REASONS.join(' / ')}`,
      );
    }
    if (!out.includes(value)) out.push(value);
  }
  return out;
}
