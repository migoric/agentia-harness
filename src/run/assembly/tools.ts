import {
  type AgentTool,
  isSuccessStopReason,
  type JsonSchema,
  runCapabilityLoop,
  subagentToTool,
} from '@migor/agentia';
import type { AgentAsset, Asset, AssetSet, SkillAsset } from '../../assets/types.js';
import { HarnessError } from '../../errors.js';
import { buildStubTools } from '../stub/stub-tool.js';
import type { StubWorld } from '../stub/stub-world.js';
import { REFERENCE_TOOL, referenceTool, splitReferences } from './references.js';

/**
 * 子循环没指定模型时的兜底 —— 取本工程**实际生效**的模型（`config.model ??
 * agent.model ?? agentia 缺省`），与传给主 app 的是同一个值。
 *
 * 上游 `runCapabilityLoop` 刻意「不继承主 run 的 model」：它继承 `ctx.client`（所以端点
 * 不会分裂），但 `model` 只认调用方显式给的值，没给就用引擎缺省 `claude-opus-5`。
 * 对换端点的工程这是双重的静默错误：
 * 1. 技能 / 子 agent 拿着 `claude-opus-5` 这个名字去打 DeepSeek 的端点（严格端点会 404，
 *    宽松端点会悄悄按另一档计价）；
 * 2. 成本账按 Opus 单价算，本地实测一轮 1158 token 被记成 $0.02375，实际约 $0.0006
 *    —— 40 倍，而且 `maxCostUsd` 会在技能那一步提前触发。
 *
 * 资产上的 `model` 优先于这里的兜底（某个技能可以故意用别的模型）。
 */
export interface SubloopDefaults {
  readonly model?: string | undefined;
  readonly maxIterations?: number | undefined;
}

/** 技能与子 agent 共用的入参形状：只收一段任务描述 */
const TASK_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    task: {
      type: 'string',
      description: '交给它的任务描述。它看不到你的对话历史，上下文请一并写进来。',
    },
  },
  required: ['task'],
  additionalProperties: false,
};

/**
 * 技能资产 → 工具。
 *
 * 桥梁是 `runCapabilityLoop`（agentia 的公共原语，@Skill 内部用的就是它）：它在
 * **当前工具调用**里拉起一条受限子循环，所以技能天然是一个 capability span，
 * 成本、迭代数、失败原因全部落进同一棵 trace —— 这正是 RSI 归因要读的东西。
 *
 * 三个刻意的取舍：
 *
 * 1. **正文即 system**。技能不是「一段可拼接的提示词」，而是一次独立子运行的
 *    完整系统提示。它看不到主 agent 的历史（上下文隔离），只拿到 `task`。
 *    代价是主 agent 必须把上下文写进 task；收益是技能行为可独立评测 ——
 *    而「可独立评测」是 RSI 能验证改动的唯一前提。
 * 2. **非正常收尾就抛**。子循环 `max_tokens` / `aborted` 时若把半截文本当结果返回，
 *    主 agent 会当成结论继续跑，错误被层层放大。抛出去让模型自己决定换路。
 * 3. **入参只有一个 task 字符串**。多字段 schema 会引诱模型编造参数；绝大多数技能
 *    要的就是一段任务描述，多余的结构化留给 agent 资产（system + tools）。
 */
export function buildSkillTools(
  skills: readonly SkillAsset[],
  defaults: SubloopDefaults = {},
  /**
   * 额外挂进**每个**技能子循环的工具（当前只有工具桩）。
   *
   * 传进来的这份已经按**调用方 agent** 的 `businessTools` 收窄过；技能自己的
   * `businessTools` 声明再在这之上收一层（见下面的 `extra` 过滤）。两层都要：
   * 只按 agent 收，技能仍能调它不该调的那一个；只按技能收，一个被收窄的角色
   * 只要委派给任意技能就能绕过自己的边界。
   */
  extra: readonly AgentTool[] = [],
): AgentTool[] {
  assertNoCycles(skills.filter((s) => !s.retired));
  const byName = new Map(skills.map((s) => [s.name, s]));
  const built = new Map<string, AgentTool>();

  const build = (name: string): AgentTool => {
    const cached = built.get(name);
    if (cached !== undefined) return cached;
    const asset = byName.get(name);
    if (asset === undefined) {
      throw new HarnessError(
        'asset.missing',
        `技能引用不存在的能力 "${name}"（可用: ${[...byName.keys()].sort().join(', ') || '无'}）`,
      );
    }
    // 第三层：参考段按需加载（见 references.ts）。装配期就切好并查重名 ——
    // 留到运行期才炸，症状是「某次调用莫名其妙多了个同名工具」。
    const split = asset.referencesOnDemand
      ? splitReferences(asset.body)
      : { system: asset.body, references: [] };
    if (
      split.references.length > 0 &&
      (asset.name === REFERENCE_TOOL || asset.tools.includes(REFERENCE_TOOL))
    ) {
      throw new HarnessError(
        'asset.invalid',
        `技能 "${asset.name}" 开了 references: on-demand，但它或它的 tools 里已有名为 "${REFERENCE_TOOL}" 的工具 —— 重名会让模型随机选`,
      );
    }
    const tool: AgentTool = {
      name: asset.name,
      description: asset.description,
      capability: 'skill',
      inputSchema: TASK_SCHEMA,
      run: async (input, ctx) => {
        if (ctx === undefined) {
          throw new HarnessError(
            'run.failed',
            `技能 "${asset.name}" 必须在 agent 工具调用里执行（拿不到 recorder 就没有 trace 归因）`,
          );
        }
        const { task } = input as SkillInput;
        // 退役的技能从工具表里静默消失（消融采纳后的状态）；引用它的技能照常装配
        const subTools = [
          ...asset.tools.filter((n) => byName.get(n)?.retired !== true).map((n) => build(n)),
          ...(split.references.length > 0 ? [referenceTool(split.references)] : []),
          // 桩排在最后：同名冲突在加载期（assertToolNames）就炸了，这里不必再判。
          // 再按**这个技能自己**的声明收一层（未声明 = 调用方给的全部）。
          ...visibleStubs(asset, extra),
        ];
        const model = asset.model ?? defaults.model;
        const maxIterations = asset.maxIterations ?? defaults.maxIterations;
        const r = await runCapabilityLoop(ctx, {
          name: asset.name,
          input: task,
          system: split.system,
          ...(subTools.length > 0 ? { tools: subTools } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(maxIterations !== undefined ? { maxIterations } : {}),
        });
        if (!isSuccessStopReason(r.stopReason)) {
          const why = r.error === undefined ? r.stopReason : `${r.stopReason}: ${r.error.message}`;
          throw new Error(`技能 "${asset.name}" 未正常收尾（${why}），未产出可用结果`);
        }
        return r.text;
      },
    };
    built.set(name, tool);
    return tool;
  };

  return skills.filter((s) => !s.retired).map((s) => build(s.name));
}

interface SkillInput {
  readonly task: string;
}

/**
 * 「这个资产能看到哪些业务工具」—— **唯一**一处规则。
 *
 * 装配（agent 那一层、技能子循环那一层）与装配签名都调用它，三处各写一遍规则的
 * 后果是漂移：签名称「菜单变了」而实际没变，或者反过来 —— 后者更贵，因为门会
 * 放行一轮什么都没改的「修复」。
 */
export function visibleStubs<T extends { readonly name: string }>(
  a: Asset,
  all: readonly T[],
): readonly T[] {
  return a.businessToolsDeclared ? all.filter((t) => a.businessTools.includes(t.name)) : all;
}

/**
 * 装配一个 agent 能看到的工具表。
 *
 * 能力清单的语义（技能与 agent 同一套）：
 * - `tools` **未声明** → 挂全部技能（缺省必须安全：安静地少挂能力是最难查的故障）；
 * - `tools: [a, b]` → 只挂这些，这是精确清单，也是多 agent 工程「这个 agent 不该能干
 *   那件事」的表达方式；
 * - `tools: []` → 一个都不挂（纯文本 agent）；
 * - `subagents: [x]` → 把 agent x 变成可委派的工具（未声明即不委派）。
 *
 * **业务工具（桩）另走一份清单**（`businessTools`，语义同上），因为它是另一个问题：
 * 「这个角色能调哪些业务动作」由权限体系决定，「能委派给谁」由组织结构决定。把两者
 * 塞进一个字段，等于要求改权限的人去审组织结构。
 *
 * 三个关键事实，都写在下面的代码旁：**子 agent 也拿业务工具**（否则委派出去什么也
 * 做不成，入口只能自己干）、**范围不继承**（子 agent 用自己声明的那份）、**技能子循环
 * 里的桩来自调用它的那个 agent**（否则收窄只对入口生效，委派一次就绕过去了）。
 *
 * 委派走 `subagentToTool`（agentia 的既有原语）而不是自己拉 `runCapabilityLoop`：
 * 它会在 trace 上写 `subagent` 属性与 `agentia.handoff.from/to`，于是「谁把活交给了谁」
 * 是 trace 里的一等事实，而不是靠命名约定反推。
 *
 * `spec.tools` 只被 `subagentToTool` 用来判断「要不要取工具」（`spec.tools?.length`），
 * 真正的过滤由传进去的 `resolveTools` 完成 —— 所以这里给的是装配好的工具名，而不是
 * provider token 路径。它**必须**包含桩名：子 agent 只有桩时（`tools: []` 但
 * `businessTools: [x]`）空清单会让 `resolveTools` 不被调用，那一层的工具就全丢了。
 */
export function buildTools(
  agent: AgentAsset,
  set: AssetSet,
  defaults: SubloopDefaults = {},
  world?: StubWorld,
): AgentTool[] {
  const stubs = set.stubs ?? [];
  // 有桩却没给世界 = 装配错。放行的话桩第一次被调用就会在 `world.set` 上抛空引用，
  // 而那会表现成「某条用例莫名其妙失败」——错误信息里连工具名都没有
  if (stubs.length > 0 && world === undefined) {
    throw new HarnessError(
      'asset.invalid',
      `工程里配置了 ${stubs.length} 个工具桩（${stubs.map((s) => s.name).join(', ')}），` +
        '但装配时没有给世界状态 —— 桩无处读写',
    );
  }
  const stubTools = world === undefined ? [] : buildStubTools(stubs, world);
  const active = set.skills.filter((s) => !s.retired);
  const agentByName = new Map(set.agents.map((a) => [a.name, a]));
  const built = new Map<string, AgentTool>();
  const activeNames = new Set(active.map((s) => s.name));
  const allSkills = active.map((s) => s.name);

  /** 未声明 = 全部（见上）；声明了就严格按清单；退役的不论声明与否都不挂 */
  const skillsOf = (a: AgentAsset): readonly string[] =>
    (a.toolsDeclared ? a.tools : allSkills).filter((n) => activeNames.has(n));

  /** 这个资产能触达哪些业务工具。未声明 = 全部；声明了 = 精确清单（不继承，见文件头） */
  const businessToolsOf = (a: Asset): readonly AgentTool[] => visibleStubs(a, stubTools);

  /**
   * 每个 agent 一份技能表：技能子循环里的桩来自**这个 agent** 的范围（见
   * `buildSkillTools` 的 `extra`）。共用一份就意味着一处收窄只对入口生效，
   * 委派出去之后边界自动恢复 —— 那条边界等于不存在。
   */
  const scopes = new Map<string, ReadonlyMap<string, AgentTool>>();
  const skillToolsOf = (a: AgentAsset): ReadonlyMap<string, AgentTool> => {
    const cached = scopes.get(a.name);
    if (cached !== undefined) return cached;
    const map = new Map(
      buildSkillTools(set.skills, defaults, businessToolsOf(a)).map((t) => [t.name, t]),
    );
    scopes.set(a.name, map);
    return map;
  };

  const requireSkill = (a: AgentAsset, name: string): AgentTool => {
    const skills = skillToolsOf(a);
    const t = skills.get(name);
    if (t === undefined) {
      throw new HarnessError(
        'asset.missing',
        `引用不存在的技能 "${name}"（可用: ${[...skills.keys()].sort().join(', ') || '无'}）`,
      );
    }
    return t;
  };

  const requireAgent = (name: string, from: string): AgentAsset => {
    const a = agentByName.get(name);
    if (a === undefined) {
      throw new HarnessError(
        'asset.missing',
        `${from} 委派了不存在的 agent "${name}"（可用: ${[...agentByName.keys()].sort().join(', ') || '无'}）`,
      );
    }
    return a;
  };

  const buildAgent = (a: AgentAsset, trail: readonly string[]): AgentTool => {
    const cached = built.get(a.name);
    if (cached !== undefined) return cached;
    if (trail.includes(a.name)) {
      throw new HarnessError('asset.invalid', `agent 委派成环: ${[...trail, a.name].join(' → ')}`);
    }
    // 子工具在**装配期**全部建好：环检测才有意义。若留到运行期再解析，A→B→A 会一直
    // 跑到预算耗尽，而那一刻的 trace 里只有几十层同名 capability span。
    const children = [
      ...skillsOf(a).map((n) => requireSkill(a, n)),
      ...a.subagents.map((n) =>
        buildAgent(requireAgent(n, `agent "${a.name}"`), [...trail, a.name]),
      ),
      // 子 agent 也要有业务工具。不给的话，任何「委派出去才做得了」的事都做不成，
      // 入口只能自己干 —— 多 agent 结构在优化里必然被抹平（0.7.2 的实测结论）。
      ...businessToolsOf(a),
    ];
    const model = a.model ?? defaults.model;
    const maxIterations = a.maxIterations ?? defaults.maxIterations;
    const tool = subagentToTool(
      {
        name: a.name,
        description: a.description,
        inputSchema: TASK_SCHEMA,
        spec: {
          name: a.name,
          description: a.description,
          schema: TASK_SCHEMA,
          system: a.body,
          ...(children.length > 0 ? { tools: children.map((c) => c.name) } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(maxIterations !== undefined ? { maxIterations } : {}),
        },
      },
      () => children,
    );
    built.set(a.name, tool);
    return tool;
  };

  return [
    ...skillsOf(agent).map((n) => requireSkill(agent, n)),
    ...agent.subagents.map((n) =>
      buildAgent(requireAgent(n, `agent "${agent.name}"`), [agent.name]),
    ),
    ...businessToolsOf(agent),
  ];
}

/**
 * 静态环检测。
 *
 * 运行期才炸是不够的：A→B→A 会一直跑到栈溢出或预算耗尽，而那一刻的 trace 里
 * 只有几十层相同的 capability span，看不出根因。装配期一次 DFS 就能指名道姓。
 */
export function assertNoCycles(skills: readonly SkillAsset[]): void {
  const graph = new Map(skills.map((s) => [s.name, s.tools]));
  const state = new Map<string, 'visiting' | 'done'>();

  const visit = (name: string, trail: readonly string[]): void => {
    const mark = state.get(name);
    if (mark === 'done') return;
    if (mark === 'visiting') {
      const start = trail.indexOf(name);
      const cycle = [...trail.slice(start === -1 ? 0 : start), name];
      throw new HarnessError('asset.invalid', `技能引用成环: ${cycle.join(' → ')}`);
    }
    state.set(name, 'visiting');
    for (const next of graph.get(name) ?? []) {
      if (graph.has(next)) visit(next, [...trail, name]);
    }
    state.set(name, 'done');
  };

  for (const s of skills) visit(s.name, []);
}
