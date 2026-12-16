/**
 * job 运行体的共享形状与调参口子：`RunBase` / `JobResult` / `judgeFrom`。
 *
 * 单独成文件是行数守卫的结果：四类任务加上远端与发布后，`job-runners.ts` 超过 400 行，
 * 而「什么是一次任务的输入/输出」本来就是所有运行体共用的一段。
 */
import type { ModelClient } from '@migor/agentia';
import type { AssetSet } from '../../assets/types.js';
import type { HarnessConfig } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import type { JudgeSettings } from '../../evals/judge/judge-gate.js';
import { effectiveModel } from '../../run/assembly/app.js';

export interface RunBase {
  readonly config: HarnessConfig;
  readonly assets: AssetSet;
  readonly agent?: string | undefined;
  readonly client?: ModelClient | undefined;
  readonly signal?: AbortSignal | undefined;
  /** 当前 job 的 id（web 任务）：跑分记录用它关联任务页与取消 */
  readonly jobId?: string | undefined;
  /** 发起人（web 会话用户名）；CLI 路径不传 */
  readonly requestedBy?: string | undefined;
  readonly tuning: {
    readonly timeoutMs?: number | undefined;
    readonly concurrency?: number | undefined;
    readonly retries?: number | undefined;
    readonly repeat?: number | undefined;
    readonly judge?: JudgeSettings | undefined;
  };
  readonly onProgress?: ((message: string) => void) | undefined;
}

export interface JobResult {
  readonly ok: boolean;
  readonly summary: Record<string, unknown>;
}

export function guardTuning(base: RunBase, judge: JudgeSettings | undefined): RunBase['tuning'] {
  return { ...base.tuning, ...(judge !== undefined ? { judge } : {}) };
}

export function judgeFrom(
  spec: boolean | string | undefined,
  config: HarnessConfig,
  assets: AssetSet,
  agent: string | undefined,
): JudgeSettings | undefined {
  if (spec === undefined || spec === false) return undefined;
  if (typeof spec === 'string' && spec.trim() === '') {
    throw new HarnessError('control.invalid', 'judge 模型名不能是空串（要缺省就给 true）');
  }
  if (typeof spec === 'string') return { model: spec.trim() };
  const a =
    assets.agents.find((x) => x.name === (agent ?? assets.agents[0]?.name)) ?? assets.agents[0];
  return { model: a === undefined ? (config.model ?? 'unknown') : effectiveModel(config, a) };
}

export function reportName(): string {
  return `${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
}
