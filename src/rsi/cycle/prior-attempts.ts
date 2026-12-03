import type { WorkspacePaths } from '../../config/index.js';
import type { EvalReport } from '../../evals/types.js';
import { readCycles } from '../record/cycles.js';
import type { AssetPatch, Proposal } from '../types.js';

/**
 * 「这条提案在**同一份资产**上已经被验过了，结论是这个」—— 让 RSI 不重花那笔钱。
 *
 * 为什么这不是优化而是修正：一轮只验一个提案（单变量原则），而验证是整轮里**唯一**
 * 为改动花的钱。把那个额度花在已知答案上，这一轮真正的新提案就连机会都没有。
 *
 * **但它覆盖的面比看起来窄，这一点是实测出来的**：真机连跑四次，第三、四次的状态、
 * 提示词、教训清单完全相同（那次拒绝在账本里归 `dropped`、不进教训），模型仍然给
 * 出两种措辞 —— 「鲜奶等乳制品要在当天补货…」与「新元能满足就下新元…」。所以它省到
 * 的不是「换个说法再说一遍」，而是**同一次输出的重放**：同进程重试、崩溃恢复、
 * 以及确定性采样（temperature 0 / seed）下的重复建议。`docs/deploy.md` 有那四轮的读数。
 *
 * 把比对放宽到「语义近似」不解决这件事，只会把相似当已知答案 —— 改一个词就可能换
 * 一个结论，而判错的代价是**永久**跳过一个正当的重试。所以这里认的是窄，不认的是错。
 *
 * 但「同一份补丁」不等于「同一个实验」。结论能不能搬用取决于**跑的条件**有没有变，
 * 所以匹配是三元组 `(资产指纹, 补丁, 跑的环境)`，环境见 `RunEnv`。全部边界的取舍都是
 * 「宁可不省，不可省错」—— 判错的代价不是多花一次钱，是这一轮什么都试不了。
 *
 * 1. **只认逐字相同的补丁**（target + before + after + settings 全等）。相似不算：
 *    改一个词就可能换一个结论，那不是已知答案。
 * 2. **只认资产指纹相同的轮次**。资产变过之后同一段正文的含义就变了 —— 上一轮被拒的
 *    写法，这一轮可能是对的（别的改动改变了上下文）。指纹不同一律当新提案。
 * 3. **只认跑的环境相同的轮次**（`RunEnv` 三项全等）。换模型、加/删用例、改
 *    `--repeat` 都是「换了一个实验」：换模型是换了一个被观察对象；加用例正是
 *    `resolutionNoteOf` 建议的下一步（「约需 Y 条用例」），照做之后重跑同一份补丁，
 *    若被判重就变成「用例白加了」；改采样数会改变 `underpowered` 那条分支的结论。
 * 4. **被预算截断的那次不算结论**。`incomplete` 是「没验完」，把它当「验过且失败」
 *    会让加预算之后的正当重试被永久跳过。
 * 5. **留出集没验成的那次也不算**（`holdoutSkipped`）。批次用完 / 预算不够 / 验证崩了
 *    都不是对补丁的判定，可它们与「过了门、验过、答案是拒绝」在记录里只差这一个字段
 *    —— 认错它就把一条从没验过的提案变成永久跳过。
 */
export interface RunEnv {
  /** 生效模型签名（`models` 的排序并集；缺则退回单值 `model`）；缺席 = 不知道 */
  readonly model: string | undefined;
  /**
   * 总样本数（Σ 每条 `samples ?? 1`）。
   *
   * 不用顶层 `samples`：那个字段在 `--repeat 1` 时**整条缺席**（「缺席 = 没开重复
   * 采样，或各条不一致」，见 `EvalReport.samples`），于是「两轮都没开 repeat」会被
   * 读成「不知道」，判重直接失效 —— 默认配置下功能等于没长。总样本数恒有值，
   * 且 repeat 从 1 变 3、用例从 2 条变 3 条都会让它变。
   */
  readonly samples: number;
  /** train 用例名（排序后拼起来）；缺席 = 空报告 */
  readonly cases: string | undefined;
}

/**
 * 一次跑分的「环境签名」。
 *
 * 用 `models` 而不是 `model`：fallback 链会让一次 run 内部换模型，单值时「A → B 才
 * 跑完」会被记成「用了 A」，两次环境不同却被判成相同。集合相同才算同一个实验。
 *
 * 用例只比**名字**，不比内容：`splitReport` 刻意不给视图带 `caseFingerprint`
 * （理由见 `split.ts` —— 子集指纹与全量指纹永远不等，会让每轮都判 `case_set_changed`），
 * 所以收紧某条用例的断言在这里看不出来。那类改动要靠资产指纹或人来判断，这里只
 * 保证「用例集形状变了就不敢搬结论」—— 也就是 `resolutionNoteOf` 建议的那种改法。
 */
export function envOfReport(r: EvalReport): RunEnv {
  const model =
    r.models !== undefined && r.models.length > 0 ? [...r.models].sort().join(',') : r.model;
  return {
    model,
    samples: r.cases.reduce((sum, c) => sum + (c.samples ?? 1), 0),
    cases:
      r.cases.length === 0
        ? undefined
        : r.cases
            .map((c) => c.name)
            .sort()
            .join('\u0001'),
  };
}

/** 三项全等才算同一个实验；模型或用例名任一侧缺席都不算 —— 不知道不等于相同 */
function sameEnv(a: RunEnv, b: RunEnv): boolean {
  return (
    a.model !== undefined &&
    a.model === b.model &&
    a.samples === b.samples &&
    a.cases !== undefined &&
    a.cases === b.cases
  );
}

export interface PriorAttempt {
  readonly cycleId: string;
  readonly at: string | undefined;
  /** 那次为什么没成（门的原话，或留出集的否决理由） */
  readonly reason: string;
  /** 那次跑的环境 —— 搬结论的前提 */
  readonly env: RunEnv;
}

export interface PriorAttempts {
  readonly assetFingerprint: string;
  /** patchKey → 验过的每一次（按时间序）；同一补丁在不同环境下会有多条 */
  readonly byPatch: ReadonlyMap<string, readonly PriorAttempt[]>;
}

/** 补丁的身份 —— 四个字段全等才算「同一份」；顺序无关的 settings 按 key 排 */
export function patchKey(p: AssetPatch): string {
  const settings =
    p.settings === undefined
      ? ''
      : Object.keys(p.settings)
          .sort()
          .map((k) => `${k}=${p.settings?.[k] ?? ''}`)
          .join('\u0001');
  return [p.target, p.ablate === true ? 'retire' : '', p.before, p.after, settings].join('\u0000');
}

/**
 * 读历史里「在同一份资产上验过、且没成」的补丁。
 *
 * 数据来自 `cycles/*.json` 的 `verified[]` —— 那里已经完整记着提案本体与门的结论，
 * 不新开账本。被采纳的提案不会进来（资产变了，指纹就对不上），所以这里的每一条
 * 都是「试过、没成、且试的条件记在 `env` 里」。
 */
export function priorAttempts(config: WorkspacePaths, assetFingerprint: string): PriorAttempts {
  const byPatch = new Map<string, PriorAttempt[]>();
  for (const record of readCycles(config)) {
    for (const v of record.verified) {
      // 指纹不同 ⇒ 那一刻的资产不是现在这份，结论不可搬用
      if (v.baseline.assetFingerprint !== assetFingerprint) continue;
      // 预算截断 / 用例集变了 / 不可比：这几种「没成」不是对补丁的判定
      if (v.gate.code === 'incomplete') continue;
      // 留出集那一步**没验成**（批次用完 / 预算不够 / 验证崩了）：`holdout` 缺席而
      // `gate.ok` 为真，不拦就会落进下面「过了门但当时没有被采纳」，把一条**从没验过**
      // 的提案记成已知答案 —— 之后它每次出现都被跳过，而它其实一次都没跑过
      if (v.holdoutSkipped !== undefined) continue;
      const key = patchKey(v.proposal.patch);
      // 指纹相同却仍走到这里 ⇒ 它当时**没有**被采纳（采纳会改资产、指纹就对不上了）：
      // 要么门拒了，要么过了门但没有可核对的收益（`whyReject`），要么是 dry-run 的
      // 「本会采纳」。三种都是「这份补丁在这份资产上的答案」，措辞分开是为了让人看得懂。
      // 「没验成」的第四种已经在上面剔掉 —— 它没有答案，而不是答案是否。
      const reason =
        v.holdout !== undefined && !v.holdout.gate.ok
          ? `留出集未通过：${v.holdout.gate.reason}`
          : v.gate.ok
            ? `过了门但当时没有被采纳（${v.gate.reason}）`
            : v.gate.reason;
      const list = byPatch.get(key) ?? [];
      // 越往后越新：同一补丁被验多次时，`duplicateOf` 从后往前找
      list.push({ cycleId: record.cycleId, at: record.at, reason, env: envOfReport(v.baseline) });
      byPatch.set(key, list);
    }
  }
  return { assetFingerprint, byPatch };
}

/**
 * 这条提案是不是「已经知道答案」的那一条 —— 且是**在同样的条件下**知道的。
 *
 * 环境对不上时返回 `undefined`（而不是报错）：`prior` 是**建议性**的加速手段，
 * 拿不到它只该退化成旧行为（照验），不该让整轮停下。
 */
export function duplicateOf(
  prior: PriorAttempts | undefined,
  proposal: Proposal,
  current: EvalReport,
): PriorAttempt | undefined {
  if (prior === undefined) return undefined;
  const list = prior.byPatch.get(patchKey(proposal.patch));
  if (list === undefined) return undefined;
  const want = envOfReport(current);
  for (let i = list.length - 1; i >= 0; i--) {
    const attempt = list[i];
    if (attempt !== undefined && sameEnv(attempt.env, want)) return attempt;
  }
  return undefined;
}

/** 判重的原话 —— 三处（历史、额度外、消融）共用一份措辞 */
export function duplicateReason(attempt: PriorAttempt): string {
  const when = attempt.at === undefined ? '' : `（${attempt.at.slice(0, 10)}）`;
  return (
    `与 ${attempt.cycleId}${when} 验过的提案逐字相同，资产指纹与跑的条件（模型、采样数、用例集）` +
    `也都没变（那次：${attempt.reason}）—— 重验只会得到同一份结论，换一个方向再提`
  );
}
