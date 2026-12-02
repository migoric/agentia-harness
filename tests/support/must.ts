import assert from 'node:assert/strict';

/**
 * 取一个「可能存在」的值，并断言它存在 —— 测试里 `xs[0]!` 的替代品。
 *
 * 这个仓不用非空断言（`src/` 与 `tests/` 都不许，`biome.jsonc` 也不给测试开后门），
 * 而测试里「第一条一定是有的」这种话很多。`assert.ok` 是 `asserts value` 断言函数，
 * 收窄一次就够，所以收成一个函数而不是在每个调用点写两行 —— 两行的版本容易写成
 * `assert.ok(x)` 之后忘了它只对这一条语句生效。
 *
 * 第二个参数是失败信息，写清「应该有什么」：断言在测试里失败时，人是靠这句话定位的。
 */
export function must<T>(value: T | undefined, what = '值'): T {
  assert.ok(value !== undefined, `${what}应当存在`);
  return value;
}
