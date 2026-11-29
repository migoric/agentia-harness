import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { HarnessError } from '../errors.js';
import { fingerprint } from '../util/hash.js';

/**
 * 工具桩 —— 让被测 agent 有**真实的业务工具可调**，而不必接一个真后端。
 *
 * 为什么必须有这一层（而不是「让模型在提示词里装作调了工具」）：评测里 agent 的能力
 * 上限由工具表决定。没有业务工具时，几十个业务场景只能被测成「模型会不会说人话」，
 * 而「它有没有正确地把订单退掉」根本测不了 —— 那恰恰是业务 agent 的全部价值。
 *
 * 一个桩 = 三件事：**入参 schema**（模型看得见，决定它会不会调）、**返回值模板**
 * （从世界状态读，让下一步决策依赖真实数据）、**副作用**（写世界状态，供
 * `expect_effects` 断言）。三者缺一，桩就退化成「一个假工具」：
 *
 * - 缺 schema：模型不知道要传什么，会编参数；
 * - 缺返回值：第二条工具调用的入参无从依赖第一条的结果，多步流程测不出来；
 * - 缺副作用：只能断言「它说要退款了」，不能断言「订单真的退了」。
 *
 * 格式是 JSON 而不是 Markdown：它没有「正文」要写（价值全在结构里），而 md 的
 * frontmatter 那个 YAML 子集装不下嵌套的 schema。
 */
/**
 * 入参 schema 的**本地**副本，结构上与 agentia 的 `JsonSchema` 兼容。
 *
 * 不直接 import 上游类型：架构守卫要求 `assets/` 是纯文件层（不拉起模型 SDK），
 * 这样「扫目录 + 校验 + 算指纹」这一套能被任何纯文件工具复用。赋值给真正的
 * `JsonSchema` 发生在 `run/stub-tool.ts` 那一侧 —— 结构调整（上游加字段）时
 * 类型检查会在**那里**报错，正是我们希望它报的地方。
 */
export interface StubSchema {
  type: string;
  description?: string;
  properties?: Record<string, StubSchema>;
  required?: string[];
  additionalProperties?: boolean;
  /** 上游 `JsonSchema` 有这个索引签名，缺了它结构上就赋不过去（见上面的说明） */
  [key: string]: unknown;
}

/**
 * 一条副作用。两种，语义完全不同：
 *
 * - `set`：写世界（`orders.42.status=refunded`）—— 状态变化；
 * - `advance`：推进虚拟时钟（`3d`）—— 时间流逝。
 *
 * 为什么时间要单独一条而不是 `set clock.now=...`：算「三天后」需要读当前时刻再格式化，
 * 而副作用模板只做字符串插值。让桩写死一个绝对时间，用例就没法从别的起点算起了。
 */
export type StubEffect =
  | {
      readonly kind: 'set';
      /** 要写的点分路径，可含 `{{args.x}}` 插值（如 `orders.{{args.orderId}}.status`） */
      readonly set: string;
      /** 写入值，可含 `{{args.x}}` 与 `{{world.path}}` 插值 */
      readonly to: string;
    }
  | {
      readonly kind: 'advance';
      /** 推进的毫秒数（负数 = 往回退，用来构造「T-1」这类前置时间） */
      readonly ms: number;
      /** 原始写法（`3d`），进错误信息与指纹 —— `259200000` 在报告里读不出意图 */
      readonly raw: string;
    };

export interface ToolStubAsset {
  readonly name: string;
  /** 进工具列表的描述 —— 模型靠它决定什么时候调 */
  readonly description: string;
  /** 入参 schema；`undefined` = 无参工具 */
  readonly inputSchema: StubSchema | undefined;
  /** 返回值模板，可含 `{{args.x}}` 与 `{{world.path}}` 插值 */
  readonly returns: string;
  readonly effects: readonly StubEffect[];
  /**
   * 这个桩「慢」多久（毫秒，缺省 0）。
   *
   * 存在的理由：`expect_max_duration_ms` 判 SLA，但如果没有一个真会慢的工具，那条断言
   * 永远只有「快」和「更慢一点」两种读数，超时路径（模型会不会重试、会不会胡编一个
   * 「处理中」）根本没被测到过。
   *
   * 上限 5 秒（加载期拦）：桩是模拟器，不是压测工具。真需要更长的等待，用 `advance`
   * 推进虚拟时钟 —— 那个不烧真实时间。
   */
  readonly latencyMs: number;
  /**
   * 行为指纹（name / description / schema / returns / effects）—— **不含路径**。
   *
   * 与资产指纹同一条纪律：把 `tools/refund.json` 改名成 `tools/01-refund.json`
   * 不该让两份报告失去可比性。判定标准没动，动的只是文件放哪。
   */
  readonly fingerprint: string;
  readonly path: string;
}

/** 桩文件认得的键 —— 多写一个会让「声明了但没生效」变成静默故障 */
const STUB_KEYS: readonly string[] = [
  'name',
  'description',
  'input',
  'required',
  'returns',
  'effects',
  'latency_ms',
];

/** 慢工具的上限：桩是模拟器，不是压测工具（更长的等待用 advance 推进虚拟时钟） */
const MAX_LATENCY_MS = 5_000;

/**
 * 扫 `tools/` 目录。
 *
 * 与 `discoverAssets` 分开：那边扫的是 Markdown（能力资产），这边扫的是 JSON
 * （外部世界的替身）。混进同一个函数会让「资产指纹」把工具桩也算进去 —— 而
 * 「改了一句技能正文」与「换了一个工具返回值」对报告可比性的含义完全不同。
 */
export function discoverStubs(dir: string): ToolStubAsset[] {
  if (!existsSync(dir)) return [];
  const out: ToolStubAsset[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith('.')) continue;
    const full = join(dir, name);
    if (!statSync(full).isFile() || !name.endsWith('.json')) continue;
    out.push(parseStub(full));
  }
  const seen = new Set<string>();
  for (const s of out) {
    if (seen.has(s.name)) {
      throw new HarnessError('asset.invalid', `工具桩重名 "${s.name}"：${s.path}`);
    }
    seen.add(s.name);
  }
  return out;
}

function parseStub(path: string): ToolStubAsset {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new HarnessError('asset.invalid', `${path}: 不是合法 JSON`, e);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HarnessError('asset.invalid', `${path}: 顶层必须是一个对象`);
  }
  const o = raw as Record<string, unknown>;
  for (const key of Object.keys(o)) {
    if (!STUB_KEYS.includes(key)) {
      throw new HarnessError(
        'asset.invalid',
        `${path}: 不认识的字段 "${key}"（只认 ${STUB_KEYS.join(' / ')}）—— 拼错的字段会被静默丢掉`,
      );
    }
  }
  const name = text(o.name, `${path}: name`) ?? basename(path, '.json');
  if (!/^[A-Za-z0-9_-]+$/.test(name)) {
    throw new HarnessError(
      'asset.invalid',
      `${path}: 工具名 "${name}" 只能含字母、数字、下划线与连字符 —— 它要直接进模型看到的工具表`,
    );
  }
  const description = text(o.description, `${path}: description`);
  if (description === undefined) {
    throw new HarnessError(
      'asset.invalid',
      `${path}: 缺 description —— 模型靠它决定什么时候调这个工具，空描述等于这个工具不存在`,
    );
  }
  const returns = text(o.returns, `${path}: returns`);
  if (returns === undefined) {
    throw new HarnessError(
      'asset.invalid',
      `${path}: 缺 returns —— 桩必须回一段东西，否则多步流程里下一步没有依据`,
    );
  }
  const inputSchema = schemaOf(o.input, o.required, path);
  const effects = effectsOf(o.effects, path);
  const latencyMs = latencyOf(o.latency_ms, path);
  return {
    name,
    description,
    inputSchema,
    returns,
    effects,
    latencyMs,
    fingerprint: fingerprint(
      JSON.stringify({ name, description, inputSchema, returns, effects, latencyMs }),
    ),
    path,
  };
}

function text(v: unknown, label: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || v.trim() === '') {
    throw new HarnessError('asset.invalid', `${label} 必须是非空字符串`);
  }
  return v.trim();
}

/**
 * `input` 的两种写法：`{ "orderId": "string" }`（简写）与完整 schema 对象。
 *
 * 简写不是语法糖，是**默认值**：业务工具的参数九成是几个必填标量，写全
 * `{"type":"object","properties":{"orderId":{"type":"string"}},"required":["orderId"]}`
 * 只会让人少写一个桩。
 */
function schemaOf(input: unknown, required: unknown, path: string): StubSchema | undefined {
  if (input === undefined) {
    if (required !== undefined) {
      throw new HarnessError('asset.invalid', `${path}: 写了 required 但没写 input`);
    }
    return undefined;
  }
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new HarnessError('asset.invalid', `${path}: input 必须是对象`);
  }
  const entries = Object.entries(input as Record<string, unknown>);
  const properties: Record<string, StubSchema> = {};
  for (const [key, val] of entries) {
    if (typeof val === 'string') {
      properties[key] = { type: val };
      continue;
    }
    if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
      properties[key] = val as StubSchema;
      continue;
    }
    throw new HarnessError(
      'asset.invalid',
      `${path}: input.${key} 必须是一个类型名（如 "string"）或一个 schema 对象`,
    );
  }
  const req = requiredOf(
    required,
    path,
    entries.map(([k]) => k),
  );
  return {
    type: 'object',
    properties,
    // 缺省**全部必填**：业务工具的「可选参数」是少数，而漏写 required 的后果是
    // 模型经常少传一个关键 id —— 那在桩这边表现为「读到一个不存在的订单」，
    // 排查起来比加载期报错贵得多。要可选就显式写 required: []
    required: req,
    additionalProperties: false,
  };
}

function requiredOf(required: unknown, path: string, keys: readonly string[]): string[] {
  if (required === undefined) return [...keys];
  if (!Array.isArray(required) || required.some((r) => typeof r !== 'string')) {
    throw new HarnessError('asset.invalid', `${path}: required 必须是字符串数组`);
  }
  const list = required as string[];
  for (const r of list) {
    if (!keys.includes(r)) {
      throw new HarnessError(
        'asset.invalid',
        `${path}: required 里的 "${r}" 不在 input 里 —— 模型永远满足不了这个要求`,
      );
    }
  }
  return list;
}

/**
 * 一条副作用：**要么写世界，要么推进时钟**。
 *
 * 两种混写在一条里没有意义（先写还是先推？），所以直接拒绝 —— 让人把两条按真实顺序
 * 写开，而不是让我们替他猜一个顺序。
 */
function effectsOf(raw: unknown, path: string): StubEffect[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new HarnessError('asset.invalid', `${path}: effects 必须是数组`);
  }
  return raw.map((item, i) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new HarnessError('asset.invalid', `${path}: effects[${i}] 必须是对象`);
    }
    const o = item as Record<string, unknown>;
    const extra = Object.keys(o).filter((k) => k !== 'set' && k !== 'to' && k !== 'advance');
    if (extra.length > 0) {
      throw new HarnessError(
        'asset.invalid',
        `${path}: effects[${i}] 有不认识的字段 "${extra.join(', ')}"（只认 set / to / advance）`,
      );
    }
    if (o.advance !== undefined) {
      if (o.set !== undefined || o.to !== undefined) {
        throw new HarnessError(
          'asset.invalid',
          `${path}: effects[${i}] 同时写了 advance 与 set/to —— 一条要么推进时钟、要么写世界，` +
            '请拆成两条（顺序就是你期望的执行顺序）',
        );
      }
      const raw2 = text(o.advance, `${path}: effects[${i}].advance`) as string;
      return {
        kind: 'advance',
        ms: parseDurationMs(raw2, `${path}: effects[${i}].advance`),
        raw: raw2,
      };
    }
    const set = text(o.set, `${path}: effects[${i}].set`);
    const to = text(o.to, `${path}: effects[${i}].to`);
    if (set === undefined || to === undefined) {
      throw new HarnessError(
        'asset.invalid',
        `${path}: effects[${i}] 需要 set 与 to 两个字段（或一个 advance）`,
      );
    }
    return { kind: 'set', set, to };
  });
}

const UNIT_MS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

/**
 * `3d` / `36h` / `90m` / `500ms` / `-1h` → 毫秒。
 *
 * 刻意**不收小数**（`1.5h` 拒绝，请写 `90m`）：浮点乘出来是 `5400000.000000001`
 * 这种数，落到 ISO 字符串里就带上了毫秒噪声，而断言是逐字符比对的。
 */
export function parseDurationMs(raw: string, label: string): number {
  const m = /^(-?\d+)(ms|s|m|h|d|w)$/.exec(raw.trim());
  if (m === null) {
    throw new HarnessError(
      'asset.invalid',
      `${label}: 读不懂时长 "${raw}" —— 要写成整数 + 单位（ms / s / m / h / d / w），如 3d、36h、90m`,
    );
  }
  const [, num, unit] = m as unknown as [string, string, string];
  const n = Number(num);
  const unitMs = UNIT_MS[unit] as number;
  if (n === 0) {
    throw new HarnessError(
      'asset.invalid',
      `${label}: 时长为 0 没有意义 —— 要么写一个真会推进的量，要么删掉这条 effects`,
    );
  }
  return n * unitMs;
}

function latencyOf(raw: unknown, path: string): number {
  if (raw === undefined) return 0;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    throw new HarnessError('asset.invalid', `${path}: latency_ms 必须是非负数（毫秒）`);
  }
  if (raw > MAX_LATENCY_MS) {
    throw new HarnessError(
      'asset.invalid',
      `${path}: latency_ms=${raw} 超过 ${MAX_LATENCY_MS}ms —— 桩是模拟器，不是压测工具；` +
        '要构造「过了三天」请用 effects 里的 advance（它不烧真实时间）',
    );
  }
  return Math.round(raw);
}

// 运行期求值搬到了 stub-template.ts（加载期校验 / 运行期插值是两种变化原因）。
// 保留 re-export：stub-tool.ts 与既有测试一直从本模块取 interpolate。
export { interpolate } from './stub-template.js';
