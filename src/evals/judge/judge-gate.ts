import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createAnthropicClient, type ModelClient } from '@migor/agentia';
import type { HarnessConfig } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import { ensureEndpointEnv } from '../../run/probe/endpoint.js';
import type { EvalCase } from '../types.js';
import {
  assertCalibrated,
  type Calibration,
  calibrate,
  type Rubric,
  readGold,
  readRubric,
  rubricFingerprint,
} from './judge.js';

/**
 * 判官的**开跑前**条件 —— 全在这一个文件里，因为它们是同一件事的三面：
 * 「有没有开」「有没有校准」「校准能不能用」。
 *
 * 为什么校准放在预检而不是跑完再报警：判官一旦参与判定，它的结论会进 `passed`，
 * 进而进回归门、进 RSI 的采纳决定。**跑完才说「它可能不准」等于没用** —— 那份报告
 * 已经被人当成证据读过了。
 */

export interface JudgeSettings {
  /** 判官用哪个模型。与被打分的模型同一个会带来自偏好，但换模型要另配凭据；
   *  这里只记录，不做判断 —— 报告里写明是谁打的分，比我们替人决定更重要 */
  readonly model: string;
  /** 测试 / 重放注入。不给就按端点配置现造一个（与引擎同一个缺省） */
  readonly client?: ModelClient | undefined;
}

/**
 * 校准结果的**进程内缓存**。
 *
 * 一次 `rsi` 会跑 2~3 遍 `runSuite`（基线、候选、留出集），而校准本身要花 8 次以上
 * 模型调用。每次重算的后果不是「慢」而是「贵」—— 它会被算进这一轮的成本，然后让
 * 成本门看到一条无从解释的涨幅。
 *
 * 键里带清单指纹：改了清单，旧校准自动失效（那正是我们想要的）。
 */
const cache = new Map<string, Calibration>();

export interface JudgeReady {
  readonly calibration: Calibration | undefined;
  readonly client: ModelClient;
}

/**
 * 开跑前把判官准备好；不满足条件就抛（退出码 2/1 由调用方决定）。
 *
 * 返回的 `client` 一定可用：校准要用它，逐条打分也要用它 —— 两处各造一个客户端
 * 会在「校准用 A 端点、打分用 B 端点」时分叉，而那种分叉不会报错。
 */
export async function ensureJudgeReady(
  cases: readonly EvalCase[],
  config: HarnessConfig,
  judge: JudgeSettings | undefined,
  signal?: AbortSignal | undefined,
): Promise<JudgeReady | undefined> {
  const gated = cases.filter((c) => c.judgeGate === true);
  if (judge === undefined) {
    if (gated.length === 0) return undefined;
    throw new HarnessError(
      'eval.invalid',
      `${gated.map((c) => c.name).join(', ')} 写了 judge_gate: true（判官参与判定），` +
        '但这一轮没有开 --judge —— 不开判官时这些用例会只按规则式断言判，' +
        '而人以为自己开了质量门。加 --judge（可选 --judge=<模型名>）后重跑',
    );
  }
  const client = judge.client ?? defaultClient(config);
  if (gated.length === 0) return { calibration: undefined, client };

  const goldFile = join(config.evalsDir, 'judge-gold.json');
  if (!existsSync(goldFile)) {
    throw new HarnessError(
      'eval.invalid',
      `${gated.map((c) => c.name).join(', ')} 写了 judge_gate: true，但没有校准样本 ` +
        `（${goldFile}）—— 没校准的判官拦下的东西将近一半是它自己看错。` +
        '格式见 docs/evals.md「判官与校准」',
    );
  }
  const entries = readGold(goldFile, 'judge-gold');
  const key = cacheKey(judge.model, goldFile, gated);
  const hit = cache.get(key);
  if (hit !== undefined) return { calibration: hit, client };

  const result = await calibrate({
    entries,
    baseDir: config.evalsDir,
    client,
    model: judge.model,
    loadRubric: (file) => readRubric(file, goldFile),
    ...(signal !== undefined ? { signal } : {}),
  });
  assertCalibrated(result, goldFile);
  cache.set(key, result);
  return { calibration: result, client };
}

/** 键里带清单**内容**指纹：改了某一条问句，旧校准自动失效（那正是我们想要的） */
function cacheKey(model: string, goldFile: string, gated: readonly EvalCase[]): string {
  const rubrics = gated
    .filter((c) => c.judgeRubric !== undefined)
    .map((c) => `${c.judgeRubric?.path ?? ''}#${rubricFingerprint(c.judgeRubric as Rubric)}`)
    .sort()
    .join('|');
  return `${model}::${goldFile}::${rubrics}`;
}

/**
 * 判官用的客户端：与引擎同一个缺省（`createAnthropicClient` 读端点环境变量）。
 *
 * 这里补一次 `ensureEndpointEnv`：远程评测（`--remote`）不建本地 runner，端点映射
 * 就没人做过 —— 而判官是本进程里唯一要发模型的调用，漏了会 401 且看起来像「判官坏了」。
 */
function defaultClient(config: HarnessConfig): ModelClient {
  ensureEndpointEnv(config);
  return createAnthropicClient();
}
