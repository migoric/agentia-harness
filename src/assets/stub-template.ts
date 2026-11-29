/**
 * 桩模板的**运行期求值** —— `{{args.x}}` 与 `{{a.b.c}}` 两种占位符。
 *
 * 与 `tool-stub.ts` 分开的理由是变化原因不同：那边管「一个 JSON 文件读成什么」
 * （加载期，错一次整份资产加不进来），这里管「一次工具调用把模板填成什么」
 * （运行期，错一次只影响那一次调用）。放在一个文件里会让两者互相牵制 ——
 * 加一个占位符语法要读一遍 schema 校验，改一处校验要担心插值。
 */

/**
 * 插值求值 —— `{{args.x}}` 取实参、`{{a.b.c}}` 取世界。
 *
 * **先 args 再 world，两轮**，因为路径里可以嵌参数：
 * `{{orders.{{args.orderId}}.status}}` 第一轮变成 `{{orders.42.status}}`，
 * 第二轮才是一次普通的路径查找。反过来做（先找 world）会把内层 `{{args.` 当成
 * 路径的一部分，永远查不到。
 *
 * 查不到就抛：返回空串会让模型看到「订单状态：」然后自己编一个 —— 而桩本该是
 * 唯一的事实来源。抛出去会变成一次工具失败，模型能从错误里学到「这个单号不存在」，
 * 那反而是正确的交互。
 */
export function interpolate(
  template: string,
  args: Readonly<Record<string, unknown>>,
  world: { get(path: string): unknown },
  label: string,
): string {
  let out = template;
  // args 可能出现在内层，替换到不再变化为止（上限防死循环：值里本身带 {{ 时）
  for (let i = 0; i < 5 && out.includes('{{args.'); i++) {
    const before = out;
    out = out.replace(/\{\{\s*args\.([A-Za-z0-9_.]+)\s*\}\}/g, (_m, key: string) => {
      const v = digArg(args, key);
      if (v === undefined) {
        throw new Error(`${label}: 模板里的 {{args.${key}}} 在实参里没有`);
      }
      return render(v);
    });
    if (out === before) break;
  }
  return out.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_m, path: string) => {
    const v = world.get(path);
    if (v === undefined) {
      throw new Error(`${label}: 模板引用了世界里不存在的 ${path}（先 seed 它，或改桩）`);
    }
    return render(v);
  });
}

function digArg(args: Readonly<Record<string, unknown>>, key: string): unknown {
  if (!key.includes('.')) return args[key];
  let cur: unknown = args;
  for (const seg of key.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function render(v: unknown): string {
  return typeof v === 'string' ? v : JSON.stringify(v);
}
