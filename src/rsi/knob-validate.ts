import type { Asset } from '../assets/types.js';
import { HarnessError } from '../errors.js';

/**
 * 旋钮值的校验 —— 从 `knobs.ts` 拆出来（那个文件到 400 行上限了）。
 *
 * 拆的边界是「判什么」与「什么时候判」不同：这里只管**值本身**合法不合法
 * （写错名字、写超长度、悄悄加能力），`knobs.ts` 管**这一轮能不能提**（分级、
 * 前置证据、跑完之后声明是否兑现）。合成一个文件时，这两类判据的注释会互相
 * 打架 —— 一条是「格式不对」，一条是「这轮没资格改」。
 */

/** `[a, b]` / `a, b` / 裸列表 → 名字数组（旋钮与渲染共用同一套切法） */
export function toolNames(raw: string): string[] {
  const inner = raw.trim().replace(/^\[/, '').replace(/\]$/, '');
  return inner
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

/**
 * 校验并规范化一个旋钮值。
 *
 * 三条共同纪律：**必须真的改了**（与现值相同 ⇒ 拒，省一轮评测）、**必须合法**
 * （写错的名字会让工具表少一项而报告看起来正常）、**不许悄悄放宽**（`tools` 只能减）。
 */
export function validateKnob(key: string, raw: string, asset: Asset, source: string): string {
  if (key === 'description') return validateDescription(raw, asset, source);
  if (key === 'tools') return validateTools(raw, asset, source);
  if (key === 'businessTools') return validateBusinessTools(raw, asset, source);
  if (key === 'model') return validateModel(raw, asset, source);
  throw new HarnessError('asset.invalid', `${source}: 不认识的旋钮 "${key}"`);
}

function validateDescription(raw: string, asset: Asset, source: string): string {
  const v = raw.trim();
  if (v === '') throw new HarnessError('asset.invalid', `${source}: description 不能为空`);
  if (v.includes('\n')) {
    throw new HarnessError(
      'asset.invalid',
      `${source}: description 必须是单行（它是一句工具描述，不是段落）`,
    );
  }
  // 40 字是常见工具描述的 2~3 倍；再长就会被装配层截断，而截断后的那句话
  // 与「模型实际看到的」不一致 —— 提案以为改了 A，模型看到的是 B
  if (v.length > 160) {
    throw new HarnessError(
      'asset.invalid',
      `${source}: description 过长（${v.length} 字，上限 160）—— 它是一句选你的理由，不是正文`,
    );
  }
  if (v === asset.description.trim()) {
    throw new HarnessError(
      'asset.invalid',
      `${source}: description 与现值相同 —— 没有改动就没有可验证的东西`,
    );
  }
  return v;
}

function validateTools(raw: string, asset: Asset, source: string): string {
  if (asset.kind !== 'agent') {
    throw new HarnessError(
      'asset.invalid',
      `${source}: ${asset.kind} 资产没有 tools（只有 agent 有）`,
    );
  }
  // 没写 tools = 挂全部技能。此时给它一个显式清单**看起来**是「减」，实际语义是
  // 「从此不再跟着技能目录走」—— 以后新增的技能不会自动挂上，而这份清单里没人看得
  // 出这件事。要减就先把它写成显式清单（一次人工决定），再让 RSI 减。
  if (!asset.toolsDeclared) {
    throw new HarnessError(
      'asset.invalid',
      `${source}: ${asset.name} 没声明过 tools（缺省=挂全部技能）—— 先人工写成显式清单，` +
        '再让 RSI 减；否则「减一个」实际是「从此不再跟随技能目录」',
    );
  }
  const names = toolNames(raw);
  const dup = names.find((n, i) => names.indexOf(n) !== i);
  if (dup !== undefined) {
    throw new HarnessError('asset.invalid', `${source}: tools 里有重复项 "${dup}"`);
  }
  const unknown = names.filter((n) => !asset.tools.includes(n));
  if (unknown.length > 0) {
    throw new HarnessError(
      'asset.invalid',
      `${source}: tools 里出现当前没挂的名字 ${unknown.join(', ')} —— 只许减不许加` +
        `（现在是 ${asset.tools.join(' / ')}）。加能力要走代码通道，不该由 RSI 提`,
    );
  }
  if (names.length === asset.tools.length) {
    throw new HarnessError(
      'asset.invalid',
      `${source}: tools 与现在完全相同 —— 没有改动就没有可验证的东西`,
    );
  }
  return `[${names.join(', ')}]`;
}

/**
 * `businessTools` 的校验。
 *
 * 与 `tools` 同一条纪律（没声明就不许减、只许减、必须真的少了），但对象不同：
 * 它管的是**业务工具**这一层，agent 与 skill 都有。
 */
function validateBusinessTools(raw: string, asset: Asset, source: string): string {
  if (!asset.businessToolsDeclared) {
    throw new HarnessError(
      'asset.invalid',
      `${source}: ${asset.name} 没声明过 businessTools（缺省=全部业务工具）—— 先人工写成显式清单，` +
        '再让 RSI 减；否则「减一个」实际是「从此不再跟随 tools/ 目录」',
    );
  }
  const names = toolNames(raw);
  const dup = names.find((n, i) => names.indexOf(n) !== i);
  if (dup !== undefined) {
    throw new HarnessError('asset.invalid', `${source}: businessTools 里有重复项 "${dup}"`);
  }
  const unknown = names.filter((n) => !asset.businessTools.includes(n));
  if (unknown.length > 0) {
    throw new HarnessError(
      'asset.invalid',
      `${source}: businessTools 里出现当前没挂的名字 ${unknown.join(', ')} —— 只许减不许加` +
        `（现在是 ${asset.businessTools.join(' / ') || '（空）'}）。加权限是人的决定，不该由 RSI 提`,
    );
  }
  if (names.length === asset.businessTools.length) {
    throw new HarnessError(
      'asset.invalid',
      `${source}: businessTools 与现在完全相同 —— 没有改动就没有可验证的东西`,
    );
  }
  return `[${names.join(', ')}]`;
}

function validateModel(raw: string, asset: Asset, source: string): string {
  if (asset.kind !== 'agent') {
    throw new HarnessError('asset.invalid', `${source}: 只有 agent 有 model`);
  }
  const v = raw.trim();
  if (v === '') throw new HarnessError('asset.invalid', `${source}: model 不能为空`);
  if (!/^[A-Za-z0-9._:/-]+$/.test(v)) {
    throw new HarnessError(
      'asset.invalid',
      `${source}: model 名里不能有空白或特殊字符（收到 "${v}"）—— 写错的模型名要等第一次请求才炸`,
    );
  }
  if (v === asset.model) {
    throw new HarnessError('asset.invalid', `${source}: model 与现值相同 —— 没有改动`);
  }
  return v;
}
