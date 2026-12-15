/**
 * 跑分参数白名单与 arm 构建：只认已知键、逐项校验，未知键响亮拒绝。
 *
 * 与 `evals/run` 的 `SuiteTuning` 不同：这里多了 `models` / `agents`（多臂的轴）
 * 与 `judge` 的**显式模型名**约束（见下）。CLI 与 web 操作面共用这一份，避免两边
 * 校验口径分叉。
 */
import { HarnessError } from '../../errors.js';
import { type BenchArmSpec, type BenchParams, MAX_BENCH_ARMS } from './types.js';

const KEYS = [
  'models',
  'agents',
  'agent',
  'only',
  'repeat',
  'concurrency',
  'timeoutMs',
  'retries',
  'judge',
] as const;

function bad(message: string): never {
  throw new HarnessError('config.invalid', message);
}

/** 字符串列表：接受数组或逗号分隔的字符串；去空、去重保序、拒绝空列表 */
function listOf(v: unknown, name: string): string[] | undefined {
  if (v === undefined) return undefined;
  const raw: unknown[] =
    typeof v === 'string'
      ? v.split(',')
      : Array.isArray(v)
        ? v
        : bad(`${name} 必须是字符串数组（或逗号分隔的字符串）`);
  const items: string[] = [];
  for (const x of raw) {
    if (typeof x !== 'string' || x.trim() === '') {
      bad(`${name} 里每一项都必须是非空字符串`);
    }
    const t = x.trim();
    if (!items.includes(t)) items.push(t);
  }
  if (items.length === 0) bad(`${name} 不能是空列表（要缺省就省略这个参数）`);
  return items;
}

function intOf(v: unknown, name: string, min: number): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min) {
    bad(`${name} 必须是 ≥${min} 的整数`);
  }
  return v;
}

function positiveOf(v: unknown, name: string): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
    bad(`${name} 必须是正数`);
  }
  return v;
}

function strOf(v: unknown, name: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || v.trim() === '') bad(`${name} 必须是非空字符串`);
  return v.trim();
}

/**
 * 归一化跑分参数（`config.invalid` = 用法错，CLI 退出码 2）。
 *
 * `judge` 只收模型名而不收 `true`：缺省 `true` 的意思是「用被测对象同一个模型」，
 * 那样每个 arm 的判官都不同 —— 通过率差里混着判官口味，跑分榜从此不可比。
 */
export function normalizeBenchParams(raw: Record<string, unknown>): BenchParams {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    bad('benchmark 参数必须是对象');
  }
  for (const key of Object.keys(raw)) {
    if (!(KEYS as readonly string[]).includes(key)) {
      bad(`benchmark 参数里不认识 "${key}"（可用: ${KEYS.join(', ')}）`);
    }
  }
  const models = listOf(raw.models, 'models');
  const agents = listOf(raw.agents, 'agents');
  const agent = strOf(raw.agent, 'agent');
  if (agents !== undefined && agent !== undefined) {
    bad('agent 与 agents 只能给一个（agents 是跨 agent 同台，agent 是单个默认 agent）');
  }
  const only = listOf(raw.only, 'only');
  const repeat = intOf(raw.repeat, 'repeat', 1);
  const concurrency = intOf(raw.concurrency, 'concurrency', 1);
  const retries = intOf(raw.retries, 'retries', 0);
  const timeoutMs = positiveOf(raw.timeoutMs, 'timeoutMs');
  if (raw.judge === true || raw.judge === false) {
    bad('judge 在跑分里只能是模型名（所有 arm 共用同一个判官）；不开就省略这个参数');
  }
  const judge = strOf(raw.judge, 'judge');
  const nModels = models?.length ?? 1;
  const nAgents = agents?.length ?? 1;
  if (nModels * nAgents > MAX_BENCH_ARMS) {
    bad(
      `arm 太多了（${nModels} 个模型 × ${nAgents} 个 agent = ${nModels * nAgents}，上限 ${MAX_BENCH_ARMS}）：` +
        '分两次跑，别一次点出几十个花钱任务',
    );
  }
  return {
    ...(models !== undefined ? { models } : {}),
    ...(agents !== undefined ? { agents } : {}),
    ...(agent !== undefined ? { agent } : {}),
    ...(only !== undefined ? { only } : {}),
    ...(repeat !== undefined ? { repeat } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(retries !== undefined ? { retries } : {}),
    ...(judge !== undefined ? { judge } : {}),
  };
}

/**
 * 参数 → arm 列表（models × agents 的笛卡尔积）。
 *
 * 谁都没给时仍产出一个 arm（用工程默认配置），因为单臂跑分也是一份可留档的 scorecard：
 * 「这一版资产现在什么水平」本身就是基准。
 */
export function buildArms(
  p: BenchParams,
  fallback: { readonly model: string; readonly agent: string },
): BenchArmSpec[] {
  const models: (string | undefined)[] = p.models !== undefined ? [...p.models] : [undefined];
  const agents: (string | undefined)[] =
    p.agents !== undefined ? [...p.agents] : p.agent !== undefined ? [p.agent] : [undefined];
  const total = models.length * agents.length;
  if (total > MAX_BENCH_ARMS) {
    bad(`arm 太多了（${total} 个，上限 ${MAX_BENCH_ARMS}）`);
  }
  const arms: BenchArmSpec[] = [];
  let n = 0;
  for (const model of models) {
    for (const agent of agents) {
      n++;
      const label =
        model !== undefined && agent !== undefined
          ? `${agent} · ${model}`
          : (model ?? agent ?? `${fallback.agent} · ${fallback.model}`);
      arms.push({
        id: `arm-${n}`,
        label,
        ...(model !== undefined ? { model } : {}),
        ...(agent !== undefined ? { agent } : {}),
      });
    }
  }
  return arms;
}
