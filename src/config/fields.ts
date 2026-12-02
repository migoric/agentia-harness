/**
 * 配置字段的读取小件 —— 每个字段都在这里过一遍，好处是**同一类错只有一种说法**。
 *
 * 拆出来是为了文件长度守卫（`config.ts` 400 行），但它顺手解掉一个真问题：
 * `readString` / `envNameOf` 此前在 `config.ts` 与 `config/remote.ts` 各有一份，
 * 两处文案一样纯属运气 —— 改一边就会漂移成「同一个配置项，两个子命令两套说法」。
 *
 * 约定（与 `util/shape.ts` 同一套口径）：`fail` 由调用方注入，这里不决定错误码。
 */

import { HarnessError } from '../errors.js';

/** 字符串字段；缺席返回 undefined（「没写」与「写了空串」不是一回事） */
export function readString(v: unknown, key: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string') {
    throw new HarnessError('config.invalid', `配置字段 "${key}" 应为字符串`);
  }
  return v;
}

/** 数字字段；非有限数直接炸 —— `"5"` 与 `NaN` 都会让预算闸静默失灵 */
export function readNumber(v: unknown, key: string): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new HarnessError('config.invalid', `配置字段 "${key}" 应为有限数字`);
  }
  return v;
}

/**
 * 预算 / 步数必须是正数：`0` 和负数在 agentia 里是「不设上限」而不是「一步都不能走」，
 * 写错的后果是护栏静默消失 —— 那比没有护栏更糟，因为报告里看不出来。
 */
export function positiveNumber(v: unknown, key: string): number | undefined {
  const n = readNumber(v, key);
  if (n !== undefined && n <= 0) {
    throw new HarnessError('config.invalid', `配置字段 "${key}" 必须为正数（收到 ${n}）`);
  }
  return n;
}

/**
 * 「值应该是环境变量名」这一条只有一个实现。
 *
 * 三个地方要它（模型端点的 key、HTTP 服务的 key、远程服务的 token），而**把 key 本身
 * 填进配置文件**是同一个错，配错后的症状也一样（配置会被提交，密钥进 git）。
 * 分开写会漂移成「一边拦一边放」，所以共用这一处。
 */
export function envNameOf(value: string, where: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    throw new HarnessError(
      'config.invalid',
      `配置字段 "${where}" 应填**环境变量名**（如 DEEPSEEK_API_KEY），` +
        `key 本身放 .env（收到 "${value}"）`,
    );
  }
  return value;
}
