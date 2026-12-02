import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { HarnessError } from '../errors.js';
import { fingerprint } from '../util/hash.js';
import {
  APPROVAL_REQUIRED,
  type NormalizeOp,
  STUB_KEYS,
  type StubEffect,
  type StubSchema,
  type ToolStubAsset,
} from './stub-schema.js';

/**
 * 一个桩文件的**加载期**：读 JSON → 校验 → 算行为指纹。
 *
 * 与 `tool-stub.ts`（扫目录）分开的理由：那边管「哪些文件算桩」，这边管「一个文件
 * 能不能变成一个桩」。加载期错一次整份资产都加不进来，所以这里的每一条拒绝都带
 * 「为什么不能放过」；而目录级的重名检查留在扫的那一侧。
 */

/** 慢工具的上限：桩是模拟器，不是压测工具（更长的等待用 advance 推进虚拟时钟） */
const MAX_LATENCY_MS = 5_000;

export function parseStub(path: string): ToolStubAsset {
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
  const notFound = notFoundOf(o.not_found, path);
  const normalize = normalizeOf(o.normalize, path, Object.keys(inputSchema?.properties ?? {}));
  const approval = approvalOf(o.approval, path);
  const latencyMs = latencyOf(o.latency_ms, path);
  return {
    name,
    description,
    inputSchema,
    returns,
    effects,
    notFound,
    normalize,
    approval,
    latencyMs,
    fingerprint: fingerprint(
      JSON.stringify({
        name,
        description,
        inputSchema,
        returns,
        effects,
        notFound,
        normalize,
        approval,
        latencyMs,
      }),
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

/**
 * `not_found` —— 世界查不到时回的业务话术。
 *
 * 只许引用 `{{args.*}}`：话术里再引用世界路径，就又回到「查不到的时候还要查世界」，
 * 而那种模板在本该触发降级的那一刻会抛错 —— 降级逻辑自己失败，比没有降级更难查。
 */
function notFoundOf(raw: unknown, path: string): string | undefined {
  const t = text(raw, `${path}: not_found`);
  if (t === undefined) return undefined;
  for (const m of t.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)) {
    const key = m[1] as string;
    if (!key.startsWith('args.')) {
      throw new HarnessError(
        'asset.invalid',
        `${path}: not_found 里只能引用 {{args.*}}，不能引用世界（${key}）—— ` +
          '这条话术专门用于「世界查不到」的那一刻，它自己不能依赖世界',
      );
    }
  }
  return t;
}

/**
 * `normalize` —— 真实工具确实会做的入参规范化（`trim` / `upper` / `lower`）。
 *
 * 键必须是 `input` 里声明过的参数：规范化一个模型看不见的参数，等于写了一条永不生效
 * 的规则，而它的症状（「这个容错怎么还是没测到」）要花很久才能定位到这里。
 */
function normalizeOf(
  raw: unknown,
  path: string,
  keys: readonly string[],
): Record<string, NormalizeOp[]> {
  if (raw === undefined) return {};
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new HarnessError('asset.invalid', `${path}: normalize 必须是对象（参数名 → 操作）`);
  }
  const out: Record<string, NormalizeOp[]> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!keys.includes(key)) {
      throw new HarnessError(
        'asset.invalid',
        `${path}: normalize.${key} 不在 input 里（input 只有 ${keys.join(' / ') || '无参数'}）—— ` +
          '规范化一个模型传不过来的参数，永远不会生效',
      );
    }
    const list = typeof val === 'string' ? [val] : Array.isArray(val) ? val : null;
    if (list === null || list.length === 0) {
      throw new HarnessError(
        'asset.invalid',
        `${path}: normalize.${key} 要写一个操作名或非空数组（trim / upper / lower）`,
      );
    }
    out[key] = list.map((op) => {
      if (op !== 'trim' && op !== 'upper' && op !== 'lower') {
        throw new HarnessError(
          'asset.invalid',
          `${path}: normalize.${key} 里的 ${JSON.stringify(op)} 不认识 —— 只认 trim / upper / lower`,
        );
      }
      return op;
    });
  }
  return out;
}

/**
 * `approval: "required"` —— 调用后挂起等人工审批。
 *
 * 只认字面量 `required`：写成 `true` / `"yes"` 会被静默忽略，而症状是
 * 「声明了审批，用例却永远不挂起」—— 那种错会被读成「引擎不支持审批」。
 * 允许与 `effects` 共存：审批通过之后副作用才是真实发生的（引擎批准后会照常执行）。
 */
function approvalOf(raw: unknown, path: string): 'required' | undefined {
  if (raw === undefined) return undefined;
  if (raw !== APPROVAL_REQUIRED) {
    throw new HarnessError(
      'asset.invalid',
      `${path}: approval 只能写 "${APPROVAL_REQUIRED}"（现在是 ${JSON.stringify(raw)}）—— ` +
        '别的值不会让调用挂起，只会让人以为审批已被测到',
    );
  }
  return APPROVAL_REQUIRED;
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
