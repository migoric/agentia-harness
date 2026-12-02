/**
 * frontmatter 白名单 —— RSI 从「改措辞」跨到「改策略 / 改结构」的唯一入口。
 *
 * 提案默认只能改正文（`---` 头由 harness 维护）。这里放开一小撮**运行时真会读**
 * 的字段：改了它们，`buildApp` 装配出的 AgentApp 行为会变，评测测得出、门判得了，
 * 所以「改策略」能闭合成一轮可审计的进化。
 *
 * 两个层次，按 `--knobs` 逐级放开（见 `knobs.ts`）：
 * - **数值策略**（L0，历史行为）：maxIterations / maxCostUsd / contextBudgetTokens /
 *   retryMaxAttempts；
 * - **结构旋钮**（L1/L2/L3）：description / tools / businessTools（后两个只许减）/ model。
 *
 * 白名单以「解析得到 → 装配进 AgentApp → agentia 真的执行」为入选标准。
 * 不在此表的字段（name / version / subagents …）一旦出现在提案的 frontmatter 头里，
 * **整份提案直接拒**（不是忽略、不是只改白名单）—— 「同一提案里既有白名单又有
 * 非白名单 ⇒ 整份拒」是硬纪律：悄悄接受一半会让提案者以为另一半也生效了，
 * 而审计记录里根本没它。
 *
 * 三态纪律：`undefined` = 没提供（保持磁盘现值）；有值 = 明确覆盖。
 */
import type { Asset } from '../../assets/types.js';
import { HarnessError } from '../../errors.js';
import { parseFrontmatter } from '../../util/frontmatter.js';
import type { CapabilityMenu } from './knob-add.js';
import {
  applyKnob,
  type KnobLevel,
  knobKeys,
  levelOf,
  MAX_KNOB_LEVEL,
  normalizeTools,
  toolNames,
  validateKnob,
} from './knobs.js';

/**
 * 数值策略字段 → 校验器。新增字段必须同时满足「harness 解析 + buildApp 装配 + agentia 执行」。
 * `contextBudgetTokens` / `retryMaxAttempts` 是策略字段，由 policy-fields.ts 转成
 * agentia 策略对象（buildApp 消费），其余两个直接进 AgentApp 构造参数。
 */
const VALIDATORS: Readonly<Record<string, (v: string, source: string) => void>> = {
  maxIterations: (v, source) => positiveInt(v, source, 'maxIterations'),
  maxCostUsd: (v, source) => positiveNum(v, source, 'maxCostUsd'),
  contextBudgetTokens: (v, source) => positiveInt(v, source, 'contextBudgetTokens'),
  retryMaxAttempts: (v, source) => positiveInt(v, source, 'retryMaxAttempts'),
};

/**
 * 某类资产在某一级下允许改的字段。`maxCostUsd` 只有 agent 有（skill 资产模型上没有），
 * 给 skill 提案塞 maxCostUsd 属于「字段不属于这个资产」，同样整份拒。
 *
 * `level` 缺省 0 = 历史行为（只有数值策略）。补丁校验用 `MAX_KNOB_LEVEL`：
 * 权限（这一轮开没开 l1/l2/l3）在提案边界判过，写盘路径不该再按本轮 CLI 参数判一次
 * —— 否则「用 --knobs l2 提的提案、用默认参数 accept」会得到两个结论。
 */
export function allowedSettings(asset: Asset, level: KnobLevel = 0): readonly string[] {
  const numeric =
    asset.kind === 'agent'
      ? ['maxIterations', 'maxCostUsd', 'contextBudgetTokens', 'retryMaxAttempts']
      : ['maxIterations', 'contextBudgetTokens', 'retryMaxAttempts'];
  return [...numeric, ...knobKeys(asset, level)];
}

/** 提案里的 frontmatter 覆盖（键都在白名单内、值都已校验） */
export type Settings = Readonly<Record<string, string>>;

export interface ParsedProposal {
  readonly settings: Settings;
  readonly body: string;
  readonly declared: boolean;
  /**
   * 提案是否声明「这一改会换掉工具表」（`expect_menu_change: true`）。
   * 只在改 `tools` 时有意义；缺席 = 没声明（L2 的前置条件会拒）。
   */
  readonly expectMenuChange?: boolean | undefined;
}

/** 提案头里只属于**提案**、不落进资产的键 */
const META_KEYS = new Set(['expect_menu_change']);

/**
 * 解析提案输出里的可选 frontmatter 头。
 *
 * 输入是提案的完整 `after`：
 * - 若以 `---` 开头，解析这段头 + 其后的正文；头里的键必须**全部**在白名单内且通过校验，
 *   否则整份拒（含「混入了非白名单字段」）。返回 `{ settings, body, declared: true }`。
 * - 若不以 `---` 开头，就是纯正文（旧行为），返回 `{ settings: {}, body, declared: false }`。
 *
 * `level` 是这一轮**允许**的最高旋钮级别（`--knobs`）。写超了不是「忽略」，是整份拒 ——
 * 理由与白名单同一条：让人以为改了、其实没改，比直接拒更贵。
 *
 * 只在**提案边界**调用一次：renderFile 消费的是已经校验过的 Settings，不重复解析。
 */
export function parseProposalBody(
  after: string,
  asset: Asset,
  source: string,
  level: KnobLevel = 0,
  /**
   * 工程里现成可用的能力清单（`menuOf(assets)`）。缺席 ⇒ `tools` / `businessTools`
   * 退回「只许减」：没有清单就无从判断「这个名字是不是真的存在」。
   */
  menu?: CapabilityMenu,
): ParsedProposal {
  if (!after.trimStart().startsWith('---')) {
    return { settings: {}, body: after, declared: false };
  }
  const fm = parseFrontmatter(after, source);
  const allowed = new Set(allowedSettings(asset, MAX_KNOB_LEVEL));
  const reachable = new Set(allowedSettings(asset, level));
  const settings: Record<string, string> = {};
  let expectMenuChange: boolean | undefined;

  for (const [key, raw] of Object.entries(fm.data)) {
    if (META_KEYS.has(key)) {
      expectMenuChange = metaBool(key, raw, source);
      continue;
    }
    if (!allowed.has(key)) {
      throw new HarnessError(
        'asset.invalid',
        `${source}: 提案的 frontmatter 含非白名单字段 "${key}" —— ` +
          `只允许改 ${[...reachable].join(' / ')}；整份提案已拒（不会只改白名单那一半）`,
      );
    }
    if (!reachable.has(key)) {
      const need = levelOf(key);
      throw new HarnessError(
        'asset.invalid',
        `${source}: "${key}" 属于 L${need} 结构旋钮，但这一轮只开到 L${level}` +
          `（要改就加 --knobs l${need}）—— 整份提案已拒`,
      );
    }
    if (levelOf(key) !== undefined) {
      settings[key] = validateKnob(key, scalarOf(key, raw, source), asset, source, menu);
      continue;
    }
    if (typeof raw !== 'string') {
      throw new HarnessError('asset.invalid', `${source}: 白名单字段 "${key}" 必须是标量`);
    }
    VALIDATORS[key]?.(raw, source);
    settings[key] = raw;
  }
  if (Object.keys(settings).length === 0) {
    throw new HarnessError(
      'asset.invalid',
      `${source}: 提案输出了 frontmatter 头却没有任何可用字段（空头没有意义）`,
    );
  }
  if (
    expectMenuChange === true &&
    settings.tools === undefined &&
    settings.businessTools === undefined
  ) {
    throw new HarnessError(
      'asset.invalid',
      `${source}: 声明了 expect_menu_change 却没改 tools / businessTools —— 菜单不会变，这句声明是假的`,
    );
  }
  return {
    settings,
    body: fm.body,
    declared: true,
    ...(expectMenuChange !== undefined ? { expectMenuChange } : {}),
  };
}

/** `tools` / `businessTools` 在 frontmatter 里是数组；其余白名单字段是标量。统一成「可校验的字符串」 */
function scalarOf(key: string, raw: string | readonly string[], source: string): string {
  if (key === 'tools' || key === 'businessTools') {
    return normalizeTools(typeof raw === 'string' ? raw : `[${raw.join(', ')}]`);
  }
  if (typeof raw !== 'string') {
    throw new HarnessError('asset.invalid', `${source}: "${key}" 必须是标量`);
  }
  return raw;
}

function metaBool(key: string, raw: string | readonly string[], source: string): boolean {
  const v = (typeof raw === 'string' ? raw : raw.join(',')).trim();
  if (v === 'true') return true;
  if (v === 'false') return false;
  throw new HarnessError('asset.invalid', `${source}: ${key} 只能是 true / false（收到 "${v}"）`);
}

/** 把已校验的 Settings 应用到资产：返回改了运行时字段的新资产（正文不变） */
export function applySettings(asset: Asset, settings: Settings): Asset {
  if (Object.keys(settings).length === 0) return asset;
  const next = { ...asset } as Record<string, unknown>;
  if (settings.maxIterations !== undefined) next.maxIterations = Number(settings.maxIterations);
  if (asset.kind === 'agent' && settings.maxCostUsd !== undefined) {
    next.maxCostUsd = Number(settings.maxCostUsd);
  }
  // 声明式策略字段更新到原始值表，buildApp 据此重转策略对象（验证时用的是内存 patched 资产）
  const policyKeys = ['contextBudgetTokens', 'retryMaxAttempts'];
  const updated = { ...asset.policyFields };
  let changed = false;
  for (const k of policyKeys) {
    // 取一次再判：`Record<string, string>` 上 `settings[k]` 两次取值之间的收窄不成立
    // （`noUncheckedIndexedAccess`），于是老写法只能在第二次取值上挂一个非空断言
    const v = settings[k];
    if (v === undefined) continue;
    updated[k] = v;
    changed = true;
  }
  if (changed) next.policyFields = updated;
  // 结构旋钮：描述 / 工具表 / 模型。写在这里而不是各调用点，是因为「验证时看到的行为」
  // 与「采纳后磁盘上的行为」必须是同一份推导 —— 两处各写一遍，迟早有一处漏改。
  let current = next as unknown as Asset;
  for (const key of Object.keys(settings)) {
    const v = settings[key];
    if (levelOf(key) === undefined || v === undefined) continue;
    current = applyKnob(current, key, v);
  }
  return current;
}

/**
 * 把资产恢复到「这些字段被改成 settings 之前」。
 *
 * 差异只在两处：`settings` 里没有的键不动；`settingsBefore` 里没有的键 ⇒ 采纳时是
 * **新写**的，恢复就是删掉它（`removeKeys` 交给 renderFile）。
 *
 * 用它的地方是 `rsi case draft` 的红跑：起点必须是「修复前的资产」，而磁盘上只有
 * 修复后的那一份。
 */
export function revertAsset(
  asset: Asset,
  settings: Readonly<Record<string, string>>,
  settingsBefore: Readonly<Record<string, string>>,
): Asset {
  const out = { ...asset } as Record<string, unknown>;
  for (const key of Object.keys(settings)) {
    if (settingsBefore[key] !== undefined) continue;
    delete out[key];
    if (key === 'tools') {
      // 「原来没写 tools」= 挂全部技能；空数组是「一个都不挂」，两者不能混
      out.toolsDeclared = false;
      out.tools = [];
    }
    if (key === 'businessTools') {
      // 同上，但恢复成「未声明」= 全部业务工具
      out.businessToolsDeclared = false;
      out.businessTools = [];
    }
  }
  for (const [key, before] of Object.entries(settingsBefore)) {
    if (key === 'maxIterations') out.maxIterations = Number(before);
    else if (key === 'maxCostUsd') out.maxCostUsd = Number(before);
    else if (key === 'tools' || key === 'businessTools') {
      // 这两个键在磁盘上是数组：`settingsBefore` 存的是 `[a, b]` 这种规范化字符串，
      // 直接赋给资产会让 `businessTools.includes(...)` 在字符串上跑 —— 结果恒 false，
      // 也就是「回滚之后这个角色忽然没有任何业务工具」，而报告只会说它不规范
      out[key] = toolNames(before);
      out[`${key}Declared`] = true;
    } else out[key] = before;
  }
  // 策略字段在 policyFields 里，不是资产顶层
  const policy = { ...asset.policyFields };
  let touched = false;
  for (const key of ['contextBudgetTokens', 'retryMaxAttempts']) {
    if (settings[key] === undefined) continue;
    const before = settingsBefore[key];
    if (before === undefined) delete policy[key];
    else policy[key] = before;
    touched = true;
  }
  if (touched) out.policyFields = policy;
  return out as unknown as Asset;
}

function positiveInt(v: string, source: string, key: string): void {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) {
    throw new HarnessError('asset.invalid', `${source}: ${key} 应为正整数，收到 "${v}"`);
  }
}

function positiveNum(v: string, source: string, key: string): void {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) {
    throw new HarnessError('asset.invalid', `${source}: ${key} 应为正数，收到 "${v}"`);
  }
}
