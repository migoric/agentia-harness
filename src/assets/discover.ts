import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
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

export function discoverAssets(dirs: {
  skills: string;
  agents: string;
  /** 工具桩目录；缺席 = 这个工程没有桩（不是错误） */
  tools?: string | undefined;
}): AssetSet {
  const skills = scan(dirs.skills, 'skill') as SkillAsset[];
  const agents = scan(dirs.agents, 'agent') as AgentAsset[];
  const stubs = dirs.tools === undefined ? [] : discoverStubs(dirs.tools);
  assertToolNames(skills, agents, stubs);
  assertBusinessTools(skills, agents, stubs);
  return {
    skills,
    agents,
    ...(stubs.length > 0 ? { stubs } : {}),
    fingerprint: setFingerprint(skills, agents, stubs),
  };
}

function scan(dir: string, kind: AssetKind): Array<SkillAsset | AgentAsset> {
  if (!exists(dir)) return [];
  const out: Array<SkillAsset | AgentAsset> = [];
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith('.')) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      const entry = join(full, ENTRY_FILES[kind]);
      if (exists(entry)) out.push(parse(entry, kind));
      continue;
    }
    if (extname(name) === '.md') out.push(parse(full, kind));
  }
  return out;
}

function parse(path: string, kind: AssetKind): SkillAsset | AgentAsset {
  const text = readFileSync(path, 'utf8');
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
