import {
  AgentApp,
  jsonlTraceSink,
  resolveDefaultModel,
  SystemPrompt,
  type TraceSink,
} from '@migor/agentia';
import type { AgentAsset, AssetSet } from '../../assets/types.js';
import type { HarnessConfig } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import { buildPolicyFields } from './policy-fields.js';
import type { StubWorld } from '../stub/stub-world.js';
import { buildTools } from './tools.js';

/**
 * 装配：资产集 → 一个可跑的 `AgentApp`。
 *
 * 装配是**纯的**（同样的资产集装配出同样的 app），这让评测与 RSI 验证可以放心
 * 反复装配 —— 不会因为「这次装配多挂了什么」而让两次跑分不可比。
 *
 * 归因字段是本文件存在的主要理由之一：每一条 run 都带上
 * `harness.assets`（全体资产指纹）与 `harness.agent`（`name@version`），
 * 于是「昨天通过率掉了」可以**先看资产是否变了**，而不是先怀疑模型。
 */
export interface BuiltApp {
  readonly app: AgentApp;
  readonly agent: AgentAsset;
  /** 生效的模型名（与传给 app 的**同一个值**）—— 诊断文案靠它说话 */
  readonly model: string;
}

export interface BuildAppOptions {
  readonly config: HarnessConfig;
  readonly assets: AssetSet;
  /** 指定用哪个 agent 资产；不指定时要求恰好只有一个 */
  readonly agent?: string | undefined;
  /** 额外 sink（评测时用来拿内存里的 trace） */
  readonly extraSinks?: readonly TraceSink[] | undefined;
  /** 是否落 JSONL（评测反复跑时关掉，避免把 traces 撑爆） */
  readonly persistTraces?: boolean | undefined;
  /**
   * 工具桩要读写的那份世界状态。
   *
   * 由**调用方**持有而不是装配期新建：装配是纯的（同样的资产集装配出同样的 app），
   * 而世界是运行期状态 —— 它必须能在两次 run 之间被重置，否则前一条用例退过的款
   * 会留在后一条的库存里，而那种耦合只会表现成「结果不稳定」。
   *
   * 有桩却传 `undefined` 会在 `buildTools` 里抛（见那里的注释）。
   */
  readonly world?: StubWorld | undefined;
}

export function buildApp(opts: BuildAppOptions): BuiltApp {
  const agent = pickAgent(opts.assets, opts.agent);
  const system = new SystemPrompt({ version: agent.version }).add('role', agent.body);

  const sinks: TraceSink[] = [];
  if (opts.persistTraces !== false) {
    sinks.push(jsonlTraceSink({ path: opts.config.tracesPath }));
  }
  sinks.push(...(opts.extraSinks ?? []));

  const model = effectiveModel(opts.config, agent);
  const maxIterations = opts.config.maxIterations ?? agent.maxIterations;
  const maxCostUsd = opts.config.maxCostUsd ?? agent.maxCostUsd;
  const pricing = opts.config.pricing;
  // 声明式策略字段转成 agentia 策略对象；没写就返回空，AgentApp 用自己的缺省。
  const policy = buildPolicyFields(agent.policyFields, agent.path);

  const app = new AgentApp({
    name: opts.config.appName,
    system,
    ...(policy.contextPolicy !== undefined ? { contextPolicy: policy.contextPolicy } : {}),
    ...(policy.retry !== undefined ? { retry: policy.retry } : {}),
    // 生效模型必须一路传到技能 / 子 agent 的子循环：上游的 capability loop 只继承
    // client（端点），刻意不继承 model —— 不在这里补上就会拿 opus 的名字打 DeepSeek，
    // 成本也按 opus 单价记（见 tools.ts 的 SubloopDefaults）
    tools: buildTools(agent, opts.assets, { model, maxIterations }, opts.world),
    labels: {
      'harness.assets': opts.assets.fingerprint,
      'harness.agent': `${agent.name}@${agent.version}`,
      'harness.agent.fingerprint': agent.fingerprint,
    },
    traceContent: 'full',
    model,
    ...(maxIterations !== undefined ? { maxIterations } : {}),
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
    // 非 Anthropic 模型必须自己定价，否则成本读数是「未知」而不是 0（见 config.pricing）
    ...(Object.keys(pricing).length > 0 ? { priceOverrides: { ...pricing } } : {}),
    sinks,
  });

  return { app, agent, model };
}

/**
 * 本工程**实际生效**的模型名：配置 > agent 资产 > agentia 缺省（`AGENTIA_MODEL` env
 * → `claude-opus-5`）。
 *
 * 单独导出的理由：诊断（「这个模型没定价」）必须对着**生效值**说话。拿
 * `config.model ?? agent.model` 去算，会漏掉「两处都没有、实际用的是缺省模型」这一支，
 * 而那恰恰是最容易没定价的一支。
 */
export function effectiveModel(config: HarnessConfig, agent: AgentAsset): string {
  return config.model ?? agent.model ?? resolveDefaultModel();
}

function pickAgent(assets: AssetSet, wanted: string | undefined): AgentAsset {
  if (wanted !== undefined) {
    const hit = assets.agents.find((a) => a.name === wanted);
    if (hit === undefined) {
      const available =
        assets.agents
          .map((a) => a.name)
          .sort()
          .join(', ') || '无';
      throw new HarnessError(
        'asset.missing',
        `找不到 agent 资产 "${wanted}"（可用: ${available}）—— 一个工程至少要有一个 agents/*.md`,
      );
    }
    return hit;
  }
  const only = assets.agents[0];
  if (only === undefined) {
    throw new HarnessError(
      'asset.missing',
      '没有任何 agent 资产 —— 请在 agents/ 下放一个 .md（frontmatter 需 description，正文即 system）',
    );
  }
  if (assets.agents.length > 1) {
    const names = assets.agents
      .map((a) => a.name)
      .sort()
      .join(', ');
    throw new HarnessError(
      'asset.invalid',
      `有 ${assets.agents.length} 个 agent 资产（${names}），必须用 --agent 指定其中一个`,
    );
  }
  return only;
}
