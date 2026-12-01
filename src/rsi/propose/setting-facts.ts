import type { Asset } from '../../assets/types.js';
import type { CapabilityMenu } from './knob-add.js';
import { type KnobLevel, knobFacts, levelOf } from './knobs.js';
import type { SettingFact } from './propose-prompt.js';
import { allowedSettings } from './settings.js';

/**
 * 当前资产可改的策略字段（给提案提示词用）。值从资产的解析字段取 —— 与
 * `parseProposalBody` 的白名单同源（allowedSettings），不在这里另列一份字段名。
 *
 * 每个字段必须从**自己的**来源取当前值：maxIterations / maxCostUsd 是 AgentApp 的
 * 顶层参数，contextBudgetTokens / retryMaxAttempts 在 policyFields 里。曾把后两者
 * 落到 maxCostUsd 分支，提示词于是把「当前 0.6 美元」当成上下文预算告诉模型 ——
 * 模型自然不会去改一个看起来已经很小、且名叫美元上限的旋钮。
 *
 * 单独成文件是因为它已经长到把 `propose.ts` 顶过 400 行守卫，而它的消费者只有
 * 提示词构造一处 —— 拆出来不引入新的耦合，只是让「数值旋钮的当前值从哪取」这件事
 * 有个自己的位置。
 */
export function settingFacts(
  asset: Asset,
  level: KnobLevel = 0,
  /**
   * 工程的能力清单。给了就在 `tools` / `businessTools` 的事实后面补一句
   * 「还能加哪些」—— 提案器不知道清单时，唯一会写的「加」就是凭空发明的名字。
   * 缺席 = 不给（老调用方与夹具），提示词里也就不会出现这一句。
   */
  menu?: CapabilityMenu,
): SettingFact[] {
  const numeric = allowedSettings(asset, level).filter((key) => levelOf(key) === undefined);
  const facts: SettingFact[] = numeric.map((key) => {
    if (key === 'maxIterations') {
      return {
        key,
        current: asset.maxIterations === undefined ? '（未设置）' : String(asset.maxIterations),
        hint: '主循环最大迭代次数，正整数；绕圈/超步数时可考虑下调，让 agent 更早收敛。',
      };
    }
    if (key === 'maxCostUsd') {
      const v = asset.kind === 'agent' ? asset.maxCostUsd : undefined;
      return {
        key,
        current: v === undefined ? '（未设置）' : String(v),
        hint: '整条 run 的美元硬上限，正数；成本失控时可考虑下调。',
      };
    }
    if (key === 'contextBudgetTokens') {
      return {
        key,
        current: asset.policyFields[key] ?? '（未设置）',
        hint: '单轮上下文预算 token 数，正整数；反复压缩 / 上下文撑爆时可考虑下调。',
      };
    }
    return {
      key,
      current: asset.policyFields[key] ?? '（未设置）',
      hint: '失败重试次数上限，正整数；工具偶发失败可上调，绕圈重试可下调。',
    };
  });
  // 结构旋钮排在数值后面：它们的「当前值」形状不同（一句话 / 一个清单 / 一个模型名），
  // 定义收在 `knobs.ts`（与校验、前置条件同源），不在这里再写一份。
  const knobs = knobFacts(asset, level).map((k) => {
    const addable = menu === undefined ? undefined : addableOf(k.key, asset, menu);
    return addable === undefined ? k : { ...k, hint: `${k.hint}${addable}` };
  });
  return [...facts, ...knobs];
}

/**
 * 「还能加哪些」—— 只给名字，不给建议。
 *
 * 加能力是 L2 里唯一会**扩大**权限的动作，所以这一句刻意只陈述事实（工程里还有哪些
 * 名字没挂），不写「你可以试试加 X」：后者会让提案器把「加」当成万能修法，而四条
 * 前置（尤其「该资产本轮真的走过」）只有它自己去对照失败证据才判得准。
 */
function addableOf(key: string, asset: Asset, menu: CapabilityMenu): string | undefined {
  if (key !== 'tools' && key !== 'businessTools') return undefined;
  const current = key === 'tools' ? asset.tools : asset.businessTools;
  const declared = key === 'tools' ? asset.toolsDeclared : asset.businessToolsDeclared;
  if (!declared) {
    // 未声明 = 全部都能用。此时「加一个」是空操作，提示里说清，免得它白写一条提案
    return '（未声明 = 全部可用，没有可加的）';
  }
  const pool = key === 'tools' ? menu.skills : menu.businessTools;
  const rest = pool.filter((n) => !current.includes(n));
  return rest.length === 0
    ? '（工程里没有别的可加名字）'
    : `还能加（工程里已存在、当前没挂）：${rest.join(' / ')} —— 加**必须**有失败证据指向它。`;
}
