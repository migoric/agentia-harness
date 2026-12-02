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
 * 唯一的事实来源。
 *
 * 但「抛」不是唯一正确的降级方式，2026-12-02 在真实 `billing` 资产上被证伪过一次：
 * 抛出去会变成一次**工具异常**，模型把它读成「系统故障」，于是回答「系统返回错误，
 * 拿不到金额」—— 而真实工具对不存在的票号返回的是 `没有找到发票 X（请确认票号）`，
 * 那是**业务答案**，不是故障。两者在真实系统里对应完全不同的处置（核对票号 vs 报障）。
 *
 * 所以：默认仍然抛（严格），桩可以显式声明 `not_found` 话术，由
 * `unresolvedWorldPath` 在写世界之前探测，再降级成一次正常的业务回答。
 */
export function interpolate(
  template: string,
  args: Readonly<Record<string, unknown>>,
  world: { get(path: string): unknown },
  label: string,
): string {
  const expanded = expandArgs(template, args, label);
  return expanded.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_m, path: string) => {
    const v = world.get(path);
    if (v === undefined) {
      throw new Error(`${label}: 模板引用了世界里不存在的 ${path}（先 seed 它，或改桩）`);
    }
    return render(v);
  });
}

/**
 * 这个模板引用的**世界路径**里，第一个查不到的是哪条（查不到就返回 `undefined`）。
 *
 * 为什么需要它：`interpolate` 的契约是「查不到就抛」，而抛出去在真机上被模型读成
 * 「系统故障」而不是「没有这张票」—— 2026-12-02 在真实 `billing` 资产上实测，
 * 同一句「票号不存在」它说成过「系统返回错误」「查询失败」「没有拿到金额」三种，
 * 而真实业务工具的返回是 `没有找到发票 INV-9999（请确认票号）`。
 *
 * 于是桩需要能在**写世界之前**先问一句「这份世界够不够渲染这个模板」，够就照常跑，
 * 不够且有 `not_found` 话术就降级成一次正常的业务回答（`run/stub-tool.ts`）。
 *
 * 只回答**世界**部分：实参缺失不归它管 —— 模型少传一个 id 是它自己的错，
 * 伪装成「查不到」会让那类错误永远测不出来。
 */
export function unresolvedWorldPath(
  template: string,
  args: Readonly<Record<string, unknown>>,
  world: { get(path: string): unknown },
): string | undefined {
  let expanded: string;
  try {
    expanded = expandArgs(template, args, 'probe');
  } catch {
    // 缺实参：不是世界的问题，交给真正的求值去抛
    return undefined;
  }
  for (const m of expanded.matchAll(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g)) {
    const path = m[1] as string;
    if (world.get(path) === undefined) return path;
  }
  return undefined;
}

/**
 * 只做 `{{args.x}}` 那一轮替换（可嵌套：路径里可以嵌参数）。
 *
 * 抽出来是为了让「能不能渲染」的探测与真正的求值走**同一套替换规则**：
 * 两份实现只要有一处不一致，探测说能、求值却抛，降级就永远不生效。
 */
function expandArgs(
  template: string,
  args: Readonly<Record<string, unknown>>,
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
  return out;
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
