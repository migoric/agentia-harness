/**
 * `rsi` 段 —— **授权边界**，不是调参。
 *
 * 单独一个文件是文件长度守卫（400 行）逼出来的，但这一段确实该自己待着：`config.ts`
 * 其余部分回答「这个工程长什么样」，这一段回答「哪些东西 RSI 不许碰」。前者是描述，
 * 后者是约束，而约束写错的后果与描述写错完全不是一类。
 *
 * 目前只有一个键：`protect` —— 由人维护、RSI **不许自动改写**的资产。生产里那是
 * SLA 条款、合规措辞、品牌口径。靠文档约束不住（提案只看资产集），所以它必须是一份
 * **只读配置**：不在资产集里、不被任何提案改写，改它要人动文件。
 *
 * 两种写法都收（配置里两种都有人写）：
 * - 路径：`agents/main.md`（相对工程根，允许 `./` 前缀）；
 * - 目标名：`agent:main` / `skill:policy_faq`。
 *
 * 拼错的键要炸：`protect` 写成 `protected` 会静默不生效，而失效方是「被保护的那份
 * 资产被自动改了」—— 这类错必须在加载期拦住，不能等到出事才发现配置没读进去。
 */

import { HarnessError } from '../errors.js';
import { type Fail, objectAt, onlyKeys } from '../util/shape.js';

const fail: Fail = (message) => {
  throw new HarnessError('config.invalid', message);
};

/** 加载 `rsi` 段；缺席 = 什么都不保护（缺省不设边界，因为老工程没有这一段） */
export function readRsiConfig(v: unknown): { rsiProtect: readonly string[] } {
  if (v === undefined) return { rsiProtect: [] };
  const o = objectAt(v, '配置字段 "rsi"', fail);
  onlyKeys(o, '配置字段 "rsi"', ['protect'], fail);
  if (o.protect === undefined) return { rsiProtect: [] };
  if (!Array.isArray(o.protect)) {
    throw new HarnessError(
      'config.invalid',
      '配置字段 "rsi.protect" 应是字符串数组（例如 ["agents/main.md", "skill:policy_faq"]）',
    );
  }
  const out: string[] = [];
  for (const item of o.protect) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new HarnessError('config.invalid', '配置字段 "rsi.protect" 里的每一项都得是非空字符串');
    }
    out.push(item.trim());
  }
  return { rsiProtect: out };
}
