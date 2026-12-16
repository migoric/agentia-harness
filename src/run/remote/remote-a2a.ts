import { HarnessError } from '../../errors.js';
import { fingerprint } from '../../util/hash.js';
import type { A2AResult } from './remote-metadata.js';

/**
 * A2A 的 **HTTP 传输层**：`message/send` 与 `tasks/get` 的退避重试、终态轮询、总超时。
 *
 * 从 `remote.ts` 拆出来的理由与 `remote-metadata.ts` 相同：`remote.ts` 管「这一次
 * 评测怎么读对方的读数」，这里管「请求怎么发、失败要不要再来一次、任务还没跑完怎么办」。
 * 混在一起时这一层最难被单测覆盖（要真实服务、要制造 503、要真的挂五分钟）。
 *
 * 四条判据：
 *
 * 1. **幂等靠 `messageId`，不靠重试次数**。服务端按 `messageId` 去重，所以重发必须
 *    带同一个 id —— 由调用方生成一次、整个重试过程复用。换 id 重试等于让服务开第二个
 *    任务，评测报告会把「重试了 3 次」记成「跑了 3 个任务」的钱。
 * 2. **只有「服务端暂时不行」值得重试**：429 / 502 / 503 / 504。4xx 是「你发的东西
 *    不对」，重发只会更慢地失败；500 不在这一档（服务端自己出错，重发同一条请求不保证
 *    语义，且我们把幂等交给 `messageId`，不值得为它多烧一次完整任务的钱）。
 * 3. **blocking 不等于「已到终态」**。服务可以在它自己的等待窗口用完时如实回
 *    `working` / `submitted`（意图入口还会回 `dispatch.status = accepted`）。那不是失败，
 *    只是「还在跑」—— 直接判失败会把一个正在变长的好任务记成退化。终态只能靠
 *    `tasks/get` 等到，且必须有上限（沿用调用方的超时口径，缺省 5 分钟）。
 * 4. **超时是整段预算，不是单请求**。一次评测请求包含「发 + 退避 + 轮询」，全部受
 *    同一个 deadline 约束；否则重试三次 + 轮询五分钟会让一个 5 分钟的用例跑成 20 分钟。
 */
export interface A2AClientOptions {
  /** 服务根地址（含入口路径，如 `http://svc:18080/a2a`） */
  readonly url: string;
  readonly token: string;
  readonly fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;
  /** 整次调用（发 + 退避 + 轮询）的总预算（毫秒） */
  readonly timeoutMs: number;
  /** 外部取消（SIGINT / runSuite 的用例超时） */
  readonly externalSignal?: AbortSignal | undefined;
  /** 测试注入：让退避与轮询不真的等 */
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
}

/** 退避序列：第 n 次重试前等这么久（±20% 抖动，避免整批客户端同时回来） */
export const RETRY_DELAYS_MS = [200, 600, 1_500] as const;

/** 只有这几种状态码值得重发 —— 见头注第 2 条 */
const RETRIABLE_STATUS: ReadonlySet<number> = new Set([429, 502, 503, 504]);

/** A2A 的非终态。终态是 `completed` / `failed` / `canceled` / `input-required` */
const PENDING_STATES: ReadonlySet<string> = new Set(['submitted', 'working']);

/** 轮询从 500ms 起翻倍，封顶 2s：任务通常几十秒内完成，不需要更密 */
const POLL_START_MS = 500;
const POLL_MAX_MS = 2_000;

export function isPending(state: string | undefined): boolean {
  return state !== undefined && PENDING_STATES.has(state);
}

/**
 * 一个逻辑请求的**稳定 id**：同一 contextId + 轮次 + 正文 ⇒ 同一个 `messageId`。
 *
 * 服务端只认它做幂等（`${agentId}:${messageId}`）。重试时换 id 会让同一轮被跑成两个
 * 任务 —— 报告里的 token 与成本会凭空翻倍，而「翻了倍」看起来像提示词退步。
 */
export function messageIdOf(contextId: string, turn: number, text: string): string {
  return `${contextId}:${turn}:${fingerprint(text)}`;
}

interface RpcEnvelope {
  readonly result?: A2AResult;
  readonly error?: { readonly code?: number; readonly message?: string };
}

export class A2AClient {
  readonly #url: string;
  readonly #token: string;
  readonly #fetch: (url: string, init?: RequestInit) => Promise<Response>;
  readonly #timeoutMs: number;
  readonly #external: AbortSignal | undefined;
  readonly #sleepOverride: ((ms: number) => Promise<void>) | undefined;
  readonly #deadline: number;
  readonly #controller = new AbortController();
  readonly #timer: ReturnType<typeof setTimeout>;
  #externalAborted = false;
  readonly #onAbort = (): void => {
    this.#externalAborted = true;
    this.#controller.abort();
  };

  constructor(opts: A2AClientOptions) {
    this.#url = opts.url;
    this.#token = opts.token;
    this.#fetch = opts.fetchImpl;
    this.#timeoutMs = opts.timeoutMs;
    this.#external = opts.externalSignal;
    this.#sleepOverride = opts.sleep;
    this.#deadline = Date.now() + opts.timeoutMs;
    this.#timer = setTimeout(() => this.#controller.abort(), opts.timeoutMs);
    if (opts.externalSignal !== undefined) {
      if (opts.externalSignal.aborted) this.#onAbort();
      else opts.externalSignal.addEventListener('abort', this.#onAbort, { once: true });
    }
  }

  /** 必须调用（`finally`）：不清定时器会让进程多活五分钟 */
  dispose(): void {
    clearTimeout(this.#timer);
    this.#external?.removeEventListener('abort', this.#onAbort);
  }

  /**
   * `message/send`，blocking。`messageId` 由调用方生成并**在整段重试里复用** ——
   * 服务端只认它做幂等，换 id 就是「另一个任务」。
   */
  async send(args: {
    readonly contextId: string;
    readonly text: string;
    readonly messageId: string;
    readonly rpcId: string;
  }): Promise<A2AResult> {
    return this.#rpc({
      jsonrpc: '2.0',
      id: args.rpcId,
      method: 'message/send',
      params: {
        // 评测要结果，不要「已受理」：blocking 让服务等任务落终态再回
        configuration: { blocking: true },
        message: {
          role: 'user',
          parts: [{ kind: 'text', text: args.text }],
          contextId: args.contextId,
          messageId: args.messageId,
        },
      },
    });
  }

  /** `tasks/get` —— 幂等读，重试判据与 send 相同 */
  async getTask(taskId: string): Promise<A2AResult> {
    return this.#rpc({
      jsonrpc: '2.0',
      id: `harness-task-${taskId}`,
      method: 'tasks/get',
      params: { id: taskId },
    });
  }

  /**
   * 把「还在跑」的任务等到终态（有上限）。
   *
   * 失败时的错误必须带上 taskId：任务在服务那边还在跑，人拿这个 id 能继续查；
   * 只说「超时了」会让一次**已经花了钱**的运行变成没有下文。
   */
  async waitTerminal(taskId: string): Promise<A2AResult> {
    let delayMs = POLL_START_MS;
    for (;;) {
      const task = await this.getTask(taskId);
      if (!isPending(task.status?.state)) return task;
      if (Date.now() >= this.#deadline) {
        throw new HarnessError(
          'run.failed',
          `任务 ${taskId} 在 ${this.#timeoutMs}ms 内没到终态（最后状态 ` +
            `${String(task.status?.state)}）—— 服务那边可能还在跑，用 tasks/get ${taskId} 继续查`,
        );
      }
      await this.#sleep(delayMs);
      delayMs = Math.min(delayMs * 2, POLL_MAX_MS);
    }
  }

  #abortMessage(): string {
    return this.#externalAborted
      ? `远程调用已取消（${this.#url}）`
      : `远程 ${this.#url} 超时（${this.#timeoutMs}ms）—— 服务可能挂了或网络不通`;
  }

  async #rpc(payload: unknown): Promise<A2AResult> {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.#fetch(this.#url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${this.#token}` },
          body: JSON.stringify(payload),
          signal: this.#controller.signal,
        });
      } catch (err) {
        // 超时与外部取消都由 controller 兑现：fetch 自己不会放弃一个「连上了但永远不回」
        // 的连接，所以这两条必须在这里翻译成人话
        if (this.#controller.signal.aborted) {
          throw new HarnessError('run.failed', this.#abortMessage());
        }
        throw new HarnessError(
          'run.failed',
          `连不上 ${this.#url}：${err instanceof Error ? err.message : String(err)}`,
        );
      }
      let text: string;
      try {
        text = await res.text();
      } catch (err) {
        // 响应头到了、正文读到一半断了：与连不上同类，报清楚比抛一个裸 AbortError 好查
        throw new HarnessError(
          'run.failed',
          this.#controller.signal.aborted
            ? this.#abortMessage()
            : `读远程响应失败（${this.#url}）：${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!res.ok) {
        const message = `远程 ${this.#url} 回 HTTP ${res.status}：${text.slice(0, 200)}`;
        const retryable = RETRIABLE_STATUS.has(res.status) && attempt < RETRY_DELAYS_MS.length;
        if (!retryable) {
          throw new HarnessError(
            'run.failed',
            attempt === 0 ? message : `${message}（退避重试 ${attempt} 次后仍失败）`,
          );
        }
        await this.#backoff(attempt);
        continue;
      }
      let body: RpcEnvelope;
      try {
        body = JSON.parse(text) as RpcEnvelope;
      } catch {
        throw new HarnessError('run.failed', `远程 ${this.#url} 的响应不是 JSON`);
      }
      // JSON-RPC 错误是**逻辑结果**（任务不存在 / 参数不对），重发同一条请求不会变好
      if (body.error !== undefined) {
        throw new HarnessError(
          'run.failed',
          `远程 JSON-RPC 错误 ${String(body.error.code)}：${body.error.message ?? ''}`,
        );
      }
      return body.result ?? {};
    }
  }

  async #backoff(attempt: number): Promise<void> {
    const base = RETRY_DELAYS_MS[attempt] ?? RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1] ?? 1_500;
    // 抖动 ±20%：固定节奏会让一批并发客户端在同一毫秒回到刚重启的服务上
    await this.#sleep(base * (0.8 + Math.random() * 0.4));
    if (this.#controller.signal.aborted) {
      throw new HarnessError('run.failed', this.#abortMessage());
    }
  }

  #sleep(ms: number): Promise<void> {
    if (this.#sleepOverride !== undefined) return this.#sleepOverride(ms);
    return new Promise((resolve) => {
      const signal = this.#controller.signal;
      if (signal.aborted) {
        resolve();
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      timer = setTimeout(done, ms);
      signal.addEventListener('abort', done, { once: true });
    });
  }
}
