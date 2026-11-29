/**
 * `path=value` 这一种写法 —— 工具桩的初始状态（`seed`）与终态断言（`expect_effects`）
 * 共用同一个解析器。
 *
 * 为什么是文本而不是嵌套对象：这两处都写在 Markdown 的 frontmatter 里，而那个解析器
 * 是**刻意做小的 YAML 子集**（不支持嵌套 map、不支持多行）。写成
 * `orders.42.status=refunded` 一行一件事，diff 可读、也躲开了子集的所有限制。
 *
 * 共用一份的另一个理由：初始值与期望值如果各写一套解析，`seed: n=01` 与
 * `expect_effects: n=1` 会得出不同结果 —— 而那种分歧不会报错，只会让一条用例
 * 永远失败或永远通过。
 */

/** 字面量解析：只认这四类。`01` 会变成字符串而不是数字 1（刻意，别猜他想要什么） */
export function parseValue(raw: string): unknown {
  const t = raw.trim();
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t === 'null') return null;
  // 只认规范的十进制：`01` / `1e3` / `0x10` 都不进这个分支，它们会保持字符串
  if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(t)) return Number(t);
  return t;
}

export interface Assignment {
  /** 点分路径，如 `orders.42.status` */
  readonly path: string;
  readonly value: unknown;
}

/**
 * 读一条 `path=value`。
 *
 * `label` 进错误信息（哪条用例、哪个桩），否则「格式不对」这句话在一个有 40 条
 * 用例的工程里等于没说。
 *
 * 只切**第一个**等号：值里可以带等号（`msg=a=b` 是合法的），而路径里不会。
 */
export function readAssignment(raw: string, label: string): Assignment {
  const eq = raw.indexOf('=');
  if (eq <= 0) {
    throw new Error(`${label}: "${raw}" 格式不对，应为 "路径=值"（如 orders.42.status=refunded）`);
  }
  const path = raw.slice(0, eq).trim();
  if (path === '' || path.split('.').some((seg) => seg === '')) {
    throw new Error(`${label}: "${raw}" 的路径 "${path}" 不合法 —— 点分路径的每一段都不能为空`);
  }
  return { path, value: parseValue(raw.slice(eq + 1)) };
}
