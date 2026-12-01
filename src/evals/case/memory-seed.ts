import { readFileSync } from 'node:fs';
import { HarnessError } from '../../errors.js';

/**
 * 记忆种子的文件格式 —— 「这条用例开跑前，agent 的记忆里已经有什么」。
 *
 * 为什么需要它：`memory_keys` 只说了「水合哪些键」，而从空 store 里水合出来的仍是空。
 * 业务 agent 的问题几乎都带历史——「用户上周投诉过一次，这是第二次」「他的会员等级是
 * 金卡」。没有种子时，这类场景只能写进任务原文让模型自己假装知道，那测的是「模型会不会
 * 顺着提示词演」，而不是「它能不能正确使用记忆」。
 *
 * 为什么是 JSON 文件而不是 frontmatter 里的 `path=value`：记忆值**天然是结构化的**
 * （一份用户画像、一串工单摘要），而 `parseValue` 只认四个标量 —— 硬塞进去等于把嵌套
 * 对象降级成字符串，然后让被测对象去解析我们自己编的字符串格式。种子是**条件**，
 * 不是断言，不需要 diff 一行一件事的便利。
 *
 * 三条加载期的硬规矩（坏症状都是同一个：静默）：
 * - 文件读不到 / 不是对象 ⇒ 报错。退化成空 store 会让这条用例变成「裸 agent」，
 *   而报告里它与「带了记忆但没起作用」长得一模一样；
 * - 顶层键里混进空键 ⇒ 报错。它会长成一个读不到的键，而水合时会静默少一条；
 * - 写了 `memory_keys` 却有一条不在种子里 ⇒ 报错。那条键会水合成「不存在」，
 *   于是「记忆里没有这条」与「忘了种」再也分不开。
 */
export interface MemorySeed {
  /** 顶层键 → 任意 JSON 值（原样存进 store，不做任何解析） */
  readonly values: Readonly<Record<string, unknown>>;
  /** 实际要水合的键：写了 `memory_keys` 就用它，否则取种子的全部顶层键（保持文件里的顺序） */
  readonly keys: readonly string[];
}

/**
 * 读一个种子文件。
 *
 * `memoryKeys` 是 frontmatter 里的 `memory_keys`（可以为空）。返回的 `keys` 是**真正
 * 交给引擎**的那一份 —— 两者不一致时以显式声明为准，并在加载期校验它确实有内容，
 * 免得「声明了 3 个键，实际只水合了 2 个」这种事只能靠人读代码发现。
 */
export function readMemorySeed(
  file: string,
  memoryKeys: readonly string[],
  label: string,
): MemorySeed {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new HarnessError(
      'eval.invalid',
      `${label}: 读不到记忆种子文件 ${file} —— 没有种子时这条用例会退化成「裸 agent」，` +
        '而报告里它和「带了记忆但没起作用」长得一样',
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new HarnessError('eval.invalid', `${label}: ${file} 不是合法 JSON`, e);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HarnessError(
      'eval.invalid',
      `${label}: ${file} 顶层必须是一个对象（键 = 记忆键，值 = 任意 JSON）`,
    );
  }
  const values = raw as Record<string, unknown>;
  const present: string[] = [];
  for (const key of Object.keys(values)) {
    if (key.trim() === '') {
      throw new HarnessError(
        'eval.invalid',
        `${label}: ${file} 里有空键 —— 它会长成一个读不到的记忆键`,
      );
    }
    // 首尾空白不是键的一部分：`" profile "` 水合时会去查 `profile`，永远查不到
    if (key !== key.trim()) {
      throw new HarnessError(
        'eval.invalid',
        `${label}: ${file} 里的键 "${key}" 首尾有空白 —— 水合时查的是去空白后的名字，这条记忆会静默丢失`,
      );
    }
    present.push(key);
  }
  if (memoryKeys.length > 0) {
    const missing = memoryKeys.filter((k) => !present.includes(k));
    if (missing.length > 0) {
      throw new HarnessError(
        'eval.invalid',
        `${label}: memory_keys 里的 ${missing.join(', ')} 在 ${file} 里没有 —— ` +
          '这条记忆会水合成「不存在」，于是「记忆里本来没有」与「忘了种」再也分不开',
      );
    }
    return { values, keys: [...memoryKeys] };
  }
  if (present.length === 0) {
    throw new HarnessError(
      'eval.invalid',
      `${label}: ${file} 里一个记忆键都没有 —— 要么把内容写进去，要么删掉 memory_seed`,
    );
  }
  return { values, keys: present };
}
