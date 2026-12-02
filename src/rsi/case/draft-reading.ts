import { resolveDefaultModel } from '@migor/agentia';
import type { AssetSet } from '../../assets/types.js';
import type { HarnessConfig } from '../../config/index.js';
import { effectiveModel } from '../../run/assembly/app.js';

/**
 * 红绿双跑里的**读数**与判定 —— 从 `case/draft.ts` 拆出来（400 行守卫）。
 *
 * 这里的东西都有一个共同点：只吃「跑了什么、过了几次」，不碰模型、不碰磁盘。
 * 所以它能在测试里单独钉，也不会与编排层互相拖行数。
 */

/** 一次跑分的读数（只有判定要用的三个数） */
export interface RunReading {
  readonly samples: number;
  readonly passed: number;
  readonly failures: readonly string[];
  /**
   * 这次读数由**几行**合并而来（参数化草稿才有意义）。缺省 1。
   *
   * 为什么非要有：`combineReadings` 把「N 行 × M 次采样」压成一对 `samples/passed`，
   * 于是「1 行过、1 行没过」与「同一行 2 次采样里 1 次过」在读数上长得一模一样。
   * 前者是断言不普适（改断言），后者是修复不稳（重跑）—— 指导完全相反。
   */
  readonly rows?: number | undefined;
}

/** 全部采样都过才算绿。红绿判定要的是「必红 / 必绿」，不是「过半」 */
export function isGreen(r: RunReading): boolean {
  return r.passed === r.samples && r.samples > 0;
}

/** 修复前的失败摘要（起草提示词里那一句） */
export function excerptOf(name: string, r: RunReading): string {
  return r.failures.length === 0 ? '' : `（${name} 修复前失败：${r.failures[0]}）`;
}

/** 一条用例（或参数化模板的一行）的读数 */
export interface RowReading {
  readonly key: string;
  readonly reading: RunReading;
}

/**
 * 把多行读数合成一个 —— 参数化草稿用。
 *
 * 判据不新增：`isGreen` 仍是「passed === samples」，只是这里的样本变成了「每一行 ×
 * 每一次采样」。绿 = 这份断言在**所有数据行**上都成立；红 = 至少有一行不成立。
 * 这正是模板断言该有的语义：它对每一行都生效，漏掉一行就是把一条注定红的用例当绿的。
 *
 * 失败描述带 `[主键]` 前缀（只在多行时）：二十行的草稿失败时，人要先知道是哪一行，
 * 再谈为什么 —— 去 CSV 里数行不是诊断。
 */
export function combineReadings(rows: readonly RowReading[]): RunReading {
  const multi = rows.length > 1;
  const samples = rows.reduce((n, r) => n + r.reading.samples, 0);
  const passed = rows.reduce((n, r) => n + r.reading.passed, 0);
  const failures = rows.flatMap((r) =>
    r.reading.failures.map((f) => (multi ? `[${r.key}] ${f}` : f)),
  );
  // 单行不带 `rows`：老 sidecar 没有这个字段，多写一个 1 只会让历史记录显得不一致
  return { samples, passed, failures, ...(multi ? { rows: rows.length } : {}) };
}

/** 起草用的模型口径与提案器同源：配置 > 被指定的 agent > 主 agent > 缺省（`effectiveModel` 那一份） */
export function draftsModel(config: HarnessConfig, assets: AssetSet, agent?: string): string {
  const picked = agent === undefined ? undefined : assets.agents.find((a) => a.name === agent);
  const main = picked ?? assets.agents[0];
  return main === undefined
    ? (config.model ?? resolveDefaultModel())
    : effectiveModel(config, main);
}

/**
 * 草稿被拒时，问题最可能在哪一侧。
 *
 * 为什么要分：`examples/rsi-blank` 那一轮的 `case draft` 被拒（绿 0/3），
 * 但原来的 note 只说「修复后仍然失败 —— 断言写过头了，或者这次修复没有真的解决它」。
 * 一句话里两个「或者」，人得自己去翻 sidecar 才知道该改断言还是该重跑。
 * 而这两件事的下一步动作完全不同：改断言要花钱花人，重跑只是再采几次。
 */
export type DraftBlame =
  /** 修复前就绿：断言没有判别力，抄了当时的实际行为 */
  | 'powerless'
  /** 部分采样通过：修复不可重复，先重跑，别先改断言 */
  | 'flaky'
  /** 新断言在修复后仍不成立：写过了，或者修复没触及这一点 */
  | 'assertion'
  /** 原断言在修复后挂了：不是断言的错，是这次修复引入了回归 */
  | 'regression'
  /** 两边都有 */
  | 'mixed';

/** 绿跑的稳定度 */
export type DraftStability =
  /** 全过 */
  | 'stable'
  /** 部分采样通过：同一份资产跑出了不同结果，修复不可重复 */
  | 'flaky'
  /** 参数化草稿：有数据行不成立 —— 不是采样不稳，是断言不普适 */
  | 'partial'
  /** 全失败 */
  | 'broken';

export interface DraftVerdict {
  readonly ok: boolean;
  /** 只在被拒时有值 —— 「为什么成立」不需要归因 */
  readonly blame?: DraftBlame | undefined;
  /** 只在红跑已失败时有值 */
  readonly stability?: DraftStability | undefined;
  readonly note: string;
}

/** 行为类断言 —— 它们失败说明世界没变对；它们的 key 一出现就说明这条用例有行为判据 */
const BEHAVIOR_KEYS = /^\s*(?:expect_effects|expect_tool_counts|expect_tool_args|expect_tools)\s*:/;

/** 失败句子是不是文本类断言产生的（行为类的都以「外部状态」「工具」开头） */
function isTextFailure(failure: string): boolean {
  return failure.startsWith('正文');
}

/** `mergeFailures` 会给同一句加「（1/3 次）」；比对两句是不是同一断言前要剥掉 */
const SAMPLE_SUFFIX = /（\d+\/\d+ 次）$/;

function stripSampleSuffix(failure: string): string {
  return failure.replace(SAMPLE_SUFFIX, '');
}

/** 引一句失败原话，太长就截断 —— note 是要进一行终端输出的 */
function quote(failure: string | undefined): string {
  if (failure === undefined) return '';
  const max = 80;
  return failure.length > max ? `${failure.slice(0, max)}…` : failure;
}

/**
 * 红绿两跑 → 一句能定位的结论。
 *
 * 判定顺序是有讲究的：**先看稳定性，再看责任侧**。
 * 因为「绿 2/3」和「绿 0/3」在 `isGreen` 眼里都是「不绿」，但前者说明这次修复
 * 不可重复（重跑可能就绿了），后者说明根本没修好。把两者压成一句「修复后仍然失败」，
 * 就是把「再跑一次」和「重新提案」混成同一个动作。
 *
 * 归责只在新/原断言之间分：红跑用的是**只有新断言**的草稿（`split:false`），
 * 所以「红跑也失败的那句」＝新断言在修前就不成立；绿跑里出现同一句 ⇒ 修后仍不成立，
 * 属于断言或修复的深度问题（这两者从红绿数据上分不开，note 里如实说）。
 * 绿跑里出现红跑没有的句子 ⇒ 那是原断言，只可能是修复弄坏的。
 */
export function judgeDraft(
  red: RunReading,
  green: RunReading,
  assertions: readonly string[] = [],
): DraftVerdict {
  if (isGreen(red)) {
    return {
      ok: false,
      blame: 'powerless',
      note: `修复前就通过（${red.passed}/${red.samples}）—— 这些断言没有判别力，多半抄了当时的实际行为`,
    };
  }
  const rows = green.rows ?? 1;
  const stability: DraftStability =
    green.passed === green.samples
      ? 'stable'
      : green.passed === 0
        ? 'broken'
        : rows > 1
          ? 'partial'
          : 'flaky';
  if (stability === 'stable') {
    return {
      ok: true,
      stability,
      note: `红绿双跑成立（红 ${red.samples - red.passed}/${red.samples} 失败 → 绿 ${green.passed}/${green.samples} 全过）`,
    };
  }
  if (stability === 'partial') {
    const missed = green.samples - green.passed;
    return {
      ok: false,
      blame: 'assertion',
      stability,
      note: `断言不普适：${rows} 行共 ${green.samples} 次里 ${missed} 次不成立 —— 参数化断言对每行都生效，重跑不会让它变绿（${quote(green.failures[0])}）`,
    };
  }
  if (stability === 'flaky') {
    const missed = green.samples - green.passed;
    /*
     * 「绿 2/3」有两种完全不同的成因，处理动作相反：
     * - **行为漂移**：同一份资产有时仍做旧事 ⇒ 修复不稳，重跑；
     * - **措辞漂移**：行为每次都对，只是模型换了个说法 ⇒ 是那条文本断言写死了措辞。
     *
     * 能分开，因为证据就在手里：行为类断言（effects / tool_counts / tool_args）
     * 在绿跑里**一条都没失败**，失败的只有以「正文」开头的文本类 —— 那说明世界已经
     * 稳定地变对了。真机依据（2026-12-02 第五个陌生工程）：`subs.SUB-2207.status=active`
     * 3/3 全过，挂的只有 `expect_matches: 未(满|到)\s*7\s*天`（模型有时写「未满 7 天」、
     * 有时写「还没到 7 天」），却被判成「修复不稳，先重跑」—— 重跑一万次也不会绿。
     */
    const textual = green.failures.length > 0 && green.failures.every((f) => isTextFailure(f));
    const behavioral = assertions.some((line) => BEHAVIOR_KEYS.test(line));
    if (textual && behavioral) {
      return {
        ok: false,
        blame: 'assertion',
        stability,
        note:
          `不稳的是**文本断言**，不是修复：行为断言在绿跑里 ${green.passed}/${green.samples} 全过，` +
          `降到 ${missed} 次的是措辞（${quote(green.failures[0])}）—— 把这句删掉或收窄，` +
          '别重跑同一条（模型换个说法它就挂）',
      };
    }
    return {
      ok: false,
      blame: 'flaky',
      stability,
      note: `修复不稳：绿跑 ${green.passed}/${green.samples}，${missed} 次回到修复前的行为 —— 先重跑确认，别先改断言（${quote(green.failures[0])}）`,
    };
  }
  // 全失败：红跑失败过的那些句子 = 新断言在修前就不成立
  const redFailures = new Set(red.failures.map(stripSampleSuffix));
  const greenFailures = [...new Set(green.failures.map(stripSampleSuffix))];
  const fromNew = greenFailures.filter((f) => redFailures.has(f));
  const fromOld = greenFailures.filter((f) => !redFailures.has(f));
  if (fromOld.length > 0 && fromNew.length === 0) {
    return {
      ok: false,
      blame: 'regression',
      stability,
      note: `不是断言的问题：修复后挂的是原断言 —— ${quote(fromOld[0])}`,
    };
  }
  if (fromNew.length > 0 && fromOld.length === 0) {
    return {
      ok: false,
      blame: 'assertion',
      stability,
      note: `新断言在修复后仍不成立：${quote(fromNew[0])} —— 要么断言写过了，要么这次修复没触及它（红绿数据区分不了这两者）`,
    };
  }
  return {
    ok: false,
    blame: 'mixed',
    stability,
    note: `两类都有：新断言 ${fromNew.length} 条、原断言 ${fromOld.length} 条不成立 —— 先看 ${quote(fromNew[0] ?? fromOld[0])}`,
  };
}
