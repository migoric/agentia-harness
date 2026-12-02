import type { Assignment } from '../../util/kv.js';

/**
 * 世界的固定起点时刻。
 *
 * 为什么是固定值而不是 `Date.now()`：时钟一旦跟真实时间走，同一条用例两次跑就会
 * 得到不同的世界 —— 而「T+1 到账」这类断言会因为跑在午夜前后而随机通过。
 * 2026-01-01T00:00:00Z 只是个不含歧义的周一清晨（不是闰秒、不是月末），
 * 用例要别的起点就自己 seed `clock.now`。
 */
export const DEFAULT_NOW_MS = Date.parse('2026-01-01T00:00:00.000Z');

/** 世界时钟的路径 —— 它和订单状态住在同一张表里，因此能 seed、能插值、能断言 */
export const CLOCK_PATH = 'clock.now';

/**
 * 工具桩背后的「外部世界」—— 订单状态、库存数、发件箱、**以及时间**。
 *
 * 存在的理由：**模型说「已退款」不算数**。业务 agent 的验收标准绝大多数是状态变化，
 * 而 trace 里只有「它带着 orderId 调了退款工具」。入参对 ≠ 结果对：工具可以带着
 * 正确入参返回 error，也可以什么都没改就回一句「已处理」。要判后者，断言必须读
 * **世界**，而不是读文本或调用序列。
 *
 * 三条刻意的取舍：
 *
 * 1. **每条用例一份**（`Runner.run` 开头重置）。世界要是跨用例共享，前一条用例
 *    退过的款会留在后一条的库存里 —— 那种耦合不会报错，只会让「同一批用例换个
 *    顺序跑」得出不同结果，而归因会把它记成模型抖动。
 * 2. **值只有四种标量**（见 `parseValue`）。嵌套对象从文本里读不出来，也没必要：
 *    世界是桩写出来的，不是人设计出来的数据结构。
 * 3. **路径冲突直接抛**。`orders` 已经是字符串、又要写 `orders.42.status` 时静默
 *    覆盖，会让后面的断言读到一个刚被悄悄重置过的世界 —— 而那看起来像「断言写错了」。
 *
 * 时钟是**世界的一部分**（`clock.now` 一个普通路径），不是特殊通道：它能被 `seed`
 * 预置、被 `{{clock.now}}` 插值读出来、被 `expect_effects` 断言。这样「退款 3 天后
 * 到账」不必等三天，也不必让桩自己去读真实时间。
 */
export class StubWorld {
  private data: Record<string, unknown> = {};

  /** 换成另一份初始状态（每条用例开跑前调一次） */
  reset(seed: readonly Assignment[]): void {
    // 时钟先落在固定起点上：没有它，任何 `advance` 都会从一个 NaN 开始算
    this.data = { clock: { now: isoOf(DEFAULT_NOW_MS) } };
    for (const a of seed) this.set(a.path, a.value);
  }

  /** 当前虚拟时刻（毫秒）。`clock.now` 不是合法 ISO 时抛 —— 静默用 NaN 会毁掉之后每一步 */
  nowMs(): number {
    const v = this.get(CLOCK_PATH);
    if (typeof v !== 'string') {
      throw new Error(
        `世界时钟坏了：${CLOCK_PATH} 是 ${JSON.stringify(v)}，期望一个 ISO 时间字符串`,
      );
    }
    const ms = Date.parse(v);
    if (Number.isNaN(ms)) {
      throw new Error(`世界时钟坏了：${CLOCK_PATH} 是 "${v}"，不是一个能解析的 ISO 时间`);
    }
    return ms;
  }

  /** 把时钟往前（负数则往后）推 `ms` 毫秒 */
  advance(ms: number): void {
    if (!Number.isFinite(ms)) throw new Error(`时钟推进量必须是有限数（收到 ${ms}）`);
    this.set(CLOCK_PATH, isoOf(this.nowMs() + ms));
  }

  /** 读一个点分路径；不存在返回 `undefined`（不抛 —— 断言要能说「这个键没有」） */
  get(path: string): unknown {
    let cur: unknown = this.data;
    for (const seg of path.split('.')) {
      if (cur === null || typeof cur !== 'object') return undefined;
      cur = (cur as Record<string, unknown>)[seg];
      if (cur === undefined) return undefined;
    }
    return cur;
  }

  /** 写一个点分路径，中途缺失的层自动建成对象 */
  set(path: string, value: unknown): void {
    const segs = path.split('.');
    const last = segs.pop() as string;
    let cur: Record<string, unknown> = this.data;
    const walked: string[] = [];
    for (const seg of segs) {
      walked.push(seg);
      const next = cur[seg];
      if (next === undefined) {
        const made: Record<string, unknown> = {};
        cur[seg] = made;
        cur = made;
        continue;
      }
      if (next === null || typeof next !== 'object') {
        // 静默覆盖会把一个「seed 写错」变成一个「断言莫名其妙失败」
        throw new Error(
          `世界状态冲突：${walked.join('.')} 已经是 ${JSON.stringify(next)}，不能再往里写 ${path}`,
        );
      }
      cur = next as Record<string, unknown>;
    }
    cur[last] = value;
  }

  /** 深拷贝快照 —— 断言读它，调用方改它也不会污染世界 */
  snapshot(): Record<string, unknown> {
    return clone(this.data) as Record<string, unknown>;
  }
}

function clone(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(clone);
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = clone(val);
  return out;
}

/** 毫秒 → ISO 字符串。恒为 UTC、恒带毫秒 —— 断言要能逐字符比对 */
export function isoOf(ms: number): string {
  return new Date(ms).toISOString();
}
