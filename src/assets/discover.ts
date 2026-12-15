import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { HarnessError } from '../errors.js';
import { type Frontmatter, list, parseFrontmatter, scalar } from '../util/frontmatter.js';
import { fingerprint } from '../util/hash.js';
import { discoverStubs } from './tool-stub.js';
import type { AgentAsset, AssetKind, AssetSet, SkillAsset } from './types.js';

/**
 * 资产发现 —— 扫目录、解析 frontmatter、校验、算指纹。
 *
 * 两种布局都认（一能力一目录是给「将来带附件」留的口子，现在不额外实现附件解析）：
 *
 * ```
 * skills/repo-triage.md
 * skills/repo-triage/SKILL.md
 * agents/triage.md
 * agents/triage/AGENT.md
 * ```
 *
 * 校验口径：`description` 必需（它要进模型看到的工具列表，空描述等于模型看不见这个能力）；
 * `name` 在**两类之间**唯一（技能与 agent 共用同一个工具名空间，见 `assets/types.ts`）。
 */
const ENTRY_FILES: Record<AssetKind, string> = { skill: 'SKILL.md', agent: 'AGENT.md' };

export function discoverAssets(
  dirs: {
    skills: string;
    agents: string;
    /** 工具桩目录；缺席 = 这个工程没有桩（不是错误） */
    tools?: string | undefined;
  },
  /** 校验用：把某个文件的正文替换成候选文本再跑完整发现/交叉校验（不写盘） */
  override?: { readonly path: string; readonly text: string } | undefined,
): AssetSet {
  const skills = scan(dirs.skills, 'skill', override) as SkillAsset[];
  const agents = scan(dirs.agents, 'agent', override) as AgentAsset[];
  const stubs = dirs.tools === undefined ? [] : discoverStubs(dirs.tools);
  assertToolNames(skills, agents, stubs);
  assertBusinessTools(skills, agents, stubs);
  assertToolRefs(skills, agents, stubs);
  const warnings = collectWarnings(skills, agents, stubs);
  return {
    skills,
    agents,
    ...(stubs.length > 0 ? { stubs } : {}),
    fingerprint: setFingerprint(skills, agents, stubs),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/**
 * `tools` 里的名字必须真的存在。
 *
 * 与 `businessTools` 的校验同一形状，但后果不同：那个写错只是「少一个工具」，
 * 这个曾经是**静默丢弃**——`skillsOf` 按「未退役的技能名」过滤，于是写错的名字
 * （或已退役的名字）在装配期被无声抹掉，模型从此看不见这个能力，而报告里只表现成
 * 「模型不会用」。更贵的一种是它让 L2 白跑一轮：提案「减掉这个技能」→ 它本来就不在
 * 工具表里 → 装配签名不变 → 一整轮评测跑完才被判「改动没生效」。
 *
 * 退役的名字**不在这里拒**（消融采纳后 `tools` 里留着退役技能是既有语义，见
 * `run/tools.ts`），由 `collectWarnings` 说一次。
 */
function assertToolRefs(
  skills: readonly {
    name: string;
    path: string;
    tools: readonly string[];
    toolsDeclared: boolean;
  }[],
  agents: readonly {
    name: string;
    path: string;
    tools: readonly string[];
    toolsDeclared: boolean;
  }[],
  stubs: readonly { name: string }[],
): void {
  const known = new Set(skills.map((s) => s.name));
  const isStub = new Set(stubs.map((s) => s.name));
  const available = [...known].sort().join(', ') || '无';
  for (const a of [...skills, ...agents]) {
    if (!a.toolsDeclared) continue;
    for (const name of a.tools) {
      if (known.has(name)) continue;
      // 桩写进 tools 是**有效能力**（businessTools 缺省给全部），所以不拒 ——
      // 但这一行本身不生效，而 0.8.0 之前它确实管过桩，人很容易以为它还管
      if (isStub.has(name)) continue;
      throw new HarnessError(
        'asset.invalid',
        `${a.path}: tools 里引用了不存在的技能 "${name}"（可用: ${available}）—— ` +
          '装配期会把它静默丢掉：模型看不见这个能力，报告里只表现为「模型不会用」',
      );
    }
  }
}

/**
 * 加载期该说出口、但不该拒载的两件事。
 *
 * 1. **父级收窄、子级未声明**（H-3）：`businessTools` 不继承，于是「入口收得很紧、
 *    委派出去全放开」。父级越紧、缺口越大，而它完全静默 —— 用户以为收紧了角色，
 *    实际只收紧了入口那一次调用。
 * 2. **`tools` 里写着已退役的技能**（H-8 的另一半）：它不进工具表，而「减掉它」
 *    这样的 L2 提案不会改变装配，等于白跑一轮。
 *
 * 两条都是**警告**而不是错误：前者在「子级本来就该拿全部」的工程里是正常配置，
 * 后者是消融采纳后的既有状态。拒载会把合法工程挡在门外，静默又会让前面那两类
 * 故障继续存在 —— 所以只做一次显式打印（`assetsOf` 负责说）。
 */
function collectWarnings(
  skills: readonly SkillAsset[],
  agents: readonly AgentAsset[],
  stubs: readonly { name: string }[],
): string[] {
  const out: string[] = [];
  const byName = new Map(agents.map((a) => [a.name, a]));
  if (stubs.length > 0) {
    for (const a of agents) {
      if (!a.businessToolsDeclared) continue;
      for (const sub of a.subagents) {
        const child = byName.get(sub);
        if (child === undefined || child.businessToolsDeclared) continue;
        out.push(
          `agent "${a.name}" 收窄了 businessTools（${a.businessTools.length} 个），` +
            `但它委派的 "${sub}" 没有声明 —— 范围不继承，${sub} 会拿到全部 ` +
            `${stubs.length} 个业务工具。要收窄子级，在 agents/${sub}.md 里也写一行 businessTools`,
        );
      }
    }
  }
  const stubNames = new Set(stubs.map((s) => s.name));
  const skillNames = new Set(skills.map((s) => s.name));
  for (const a of [...skills, ...agents]) {
    for (const name of a.tools) {
      if (!stubNames.has(name) || skillNames.has(name)) continue;
      out.push(
        `${a.path}: tools 里的 "${name}" 是业务工具（tools/*.json），它挂在 businessTools 下 —— ` +
          '这一行不生效（能力仍在：businessTools 缺省就是全部）',
      );
    }
  }
  const retired = new Set(skills.filter((s) => s.retired).map((s) => s.name));
  for (const a of [...skills, ...agents]) {
    for (const name of a.tools) {
      if (!retired.has(name)) continue;
      out.push(
        `${a.path}: tools 里的 "${name}" 已退役 —— 它不进工具表，` +
          '「减掉它」这类提案也不会改变装配（白跑一轮）。要恢复就删掉它的 retired 行',
      );
    }
  }
  return out;
}

function scan(
  dir: string,
  kind: AssetKind,
  override?: { readonly path: string; readonly text: string } | undefined,
): Array<SkillAsset | AgentAsset> {
  if (!exists(dir)) return [];
  const out: Array<SkillAsset | AgentAsset> = [];
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith('.')) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      const entry = join(full, ENTRY_FILES[kind]);
      if (exists(entry)) out.push(parse(entry, kind, override));
      continue;
    }
    if (extname(name) === '.md') out.push(parse(full, kind, override));
  }
  return out;
}

function parse(
  path: string,
  kind: AssetKind,
  override?: { readonly path: string; readonly text: string } | undefined,
): SkillAsset | AgentAsset {
  const text =
    override !== undefined && resolve(override.path) === resolve(path)
      ? override.text
      : readFileSync(path, 'utf8');
  const fm = parseFrontmatter(text, path);
  const stem = basename(path, '.md');
  const name =
    scalar(fm, 'name', path) ??
    (stem === 'SKILL' || stem === 'AGENT' ? basename(dirname(path)) : stem);
  if (name === '') {
    throw new HarnessError('asset.invalid', `${path}: name 不能为空`);
  }
  const description = scalar(fm, 'description', path);
  if (description === undefined || description.trim() === '') {
    throw new HarnessError(
      'asset.invalid',
      `${path}: 缺少 description —— 它要进模型可见的工具列表，空描述等于这个能力不存在`,
    );
  }
  const body = fm.body.trim();
  if (body === '') {
    throw new HarnessError('asset.invalid', `${path}: 正文为空 —— 资产的意义就是这段文本`);
  }

  const base = {
    name,
    version: scalar(fm, 'version', path) ?? '1',
    description,
    body,
    fingerprint: fingerprint(text),
    path,
    model: scalar(fm, 'model', path),
    tools: list(fm, 'tools'),
    toolsDeclared: fm.data.tools !== undefined,
    businessTools: list(fm, 'businessTools'),
    businessToolsDeclared: fm.data.businessTools !== undefined,
    maxIterations: positiveInt(scalar(fm, 'maxIterations', path), path, 'maxIterations'),
    // 声明式策略字段的原始字符串；值校验与转译在 buildApp（policy-fields.ts），
    // 这里保持 assets 层不反向依赖 rsi。缺席的键不落进对象。
    policyFields: policyRaw(fm),
    retired: boolField(fm, 'retired', path),
    referencesOnDemand: boolField(fm, 'references', path, 'on-demand'),
  };

  if (kind === 'skill') return { ...base, kind: 'skill' };
  return {
    ...base,
    kind: 'agent',
    maxCostUsd: positiveNum(scalar(fm, 'maxCostUsd', path), path, 'maxCostUsd'),
    subagents: list(fm, 'subagents'),
  };
}

/**
 * 工具名唯一 —— 跨 kind 检查。
 *
 * 分开检查（skill 内唯一 + agent 内唯一）留下一个真实的坑：一个叫 `review` 的技能与
 * 一个叫 `review` 的 agent 同时挂上主 agent，模型看到两个同名工具，选哪个看采样。
 * 这类错在评测里表现为「同一提示词时好时坏」，最容易被误判成模型不稳定。
 */
function assertToolNames(
  skills: readonly { name: string; path: string }[],
  agents: readonly { name: string; path: string }[],
  stubs: readonly { name: string; path: string }[],
): void {
  const seen = new Map<string, string>();
  for (const a of [...skills, ...agents, ...stubs]) {
    const prev = seen.get(a.name);
    if (prev !== undefined) {
      throw new HarnessError(
        'asset.invalid',
        `工具名重名 "${a.name}"：${prev} 与 ${a.path}（技能、agent 与工具桩共用模型侧的` +
          '工具名空间，重名会让模型在两个同名工具间随机选）',
      );
    }
    seen.set(a.name, a.path);
  }
}

/**
 * `businessTools` 声明的名字必须真的存在。
 *
 * 与 `tools` 的差别：`tools` 里的名字会在装配期被解析（引用不存在的技能会抛），而
 * `businessTools` 是**过滤器**，写错一个名字的结果是「安静地少一个业务工具」——
 * 报告里表现为模型说它没这个能力，也就是最容易被读成「模型不行」的那种故障。
 * 所以在这里点名。
 */
function assertBusinessTools(
  skills: readonly {
    name: string;
    path: string;
    businessTools: readonly string[];
    businessToolsDeclared: boolean;
  }[],
  agents: readonly {
    name: string;
    path: string;
    businessTools: readonly string[];
    businessToolsDeclared: boolean;
  }[],
  stubs: readonly { name: string; path: string }[],
): void {
  const known = new Set(stubs.map((s) => s.name));
  const available = [...known].sort().join(', ') || '无';
  for (const a of [...skills, ...agents]) {
    if (!a.businessToolsDeclared) continue;
    const dup = a.businessTools.find((n, i) => a.businessTools.indexOf(n) !== i);
    if (dup !== undefined) {
      throw new HarnessError(
        'asset.invalid',
        `${a.path}: businessTools 里有重复项 "${dup}" —— 清单是集合语义，重复只会让 diff 难读`,
      );
    }
    for (const name of a.businessTools) {
      if (known.has(name)) continue;
      throw new HarnessError(
        'asset.invalid',
        `${a.path}: businessTools 里出现不存在的业务工具 "${name}"（可用: ${available}）—— ` +
          '写错一个名字不会报错，只会让这个角色安静地少一个工具',
      );
    }
  }
}

/** 全体指纹：排序后拼接，任一资产变动都会变 —— 用它一条属性归因整批资产 */
export function setFingerprint(
  skills: readonly { name: string; fingerprint: string }[],
  agents: readonly { name: string; fingerprint: string }[],
  stubs: readonly { name: string; fingerprint: string }[] = [],
): string {
  const parts = [
    ...skills.map((s) => `skill:${s.name}=${s.fingerprint}`),
    ...agents.map((a) => `agent:${a.name}=${a.fingerprint}`),
    // 桩也进指纹：返回值与副作用是被测对象的一部分。少了它，「改了退回码」与
    // 「模型退步」在报告里长得一样，而前者是我们自己改的、后者才是要修的
    ...stubs.map((s) => `tool:${s.name}=${s.fingerprint}`),
  ].sort();
  return fingerprint(parts.join('\n'));
}

/** 抽取声明式策略字段的原始字符串（键白名单在 policy-fields.ts，这里只做机械读取） */
function policyRaw(fm: Frontmatter): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ['contextBudgetTokens', 'retryMaxAttempts']) {
    const v = fm.data[key];
    if (typeof v === 'string') out[key] = v;
  }
  return out;
}

/**
 * 布尔型 frontmatter 字段。`retired` 只认 true/false；`references` 认 on-demand/off
 * （写成别的值是 asset.invalid —— 静默当成关会让作者以为开了）。
 */
function boolField(
  fm: Frontmatter,
  key: 'retired' | 'references',
  path: string,
  truthy = 'true',
): boolean {
  const v = fm.data[key];
  if (v === undefined) return false;
  if (v === truthy) return true;
  if (v === 'false' || (key === 'references' && v === 'off')) return false;
  throw new HarnessError(
    'asset.invalid',
    `${path}: ${key} 只能是 ${truthy} / false${key === 'references' ? ' / off' : ''}，收到 "${v}"`,
  );
}

function positiveInt(v: string | undefined, path: string, key: string): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) {
    throw new HarnessError('asset.invalid', `${path}: ${key} 应为正整数，收到 "${v}"`);
  }
  return n;
}

function positiveNum(v: string | undefined, path: string, key: string): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) {
    throw new HarnessError('asset.invalid', `${path}: ${key} 应为正数，收到 "${v}"`);
  }
  return n;
}

function exists(p: string): boolean {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
}
