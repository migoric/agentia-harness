/**
 * 远程舞台：把候选提示词**写到服务读的那个文件**，重载，跑完再还原。
 *
 * 这是 `rsi --remote` 的核心，也是它最危险的一段。本地 RSI 的顺序是「验证通过才落盘」，
 * 远程必须反过来 —— 候选不写进去，远程根本看不见它。于是有三个必须同时成立的保证：
 *
 * 1. **先备份再写**（`pending.ts`）：崩在中间时，下一次启动知道该还原哪个文件、从哪还原。
 * 2. **还原无论如何都执行**（调用方用 `try/finally`）：包括「评测抛错」「预算中止」。
 * 3. **还原之后要重载**：只把文件写回去而不重载，服务仍跑着尚未验证的候选 ——
 *    这是最隐蔽的一种「以为还原了」。
 *
 * 还有一条不是代码能解决的：远程只有一份活的提示词，所以**验证期间这个服务对外提供的
 * 就是候选**。`remote.allowStaging` 必须显式打开，就是为了让这件事成为有人签字的决定。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type AssetSet, findAsset } from '../../assets/types.js';
import type { HarnessConfig, RemoteConfig } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import { atomicWrite } from '../../util/atomic.js';
import { beginPending, finishPending, readPending, restoreFromPending } from '../record/pending.js';
import type { Proposal } from '../types.js';
import { PublishedGuard } from './online-guard.js';
import {
  assertLive,
  bodyDigest,
  type PromptWire,
  putPrompt,
  readBody,
  readTable,
  remoteToken,
} from './prompt-wire.js';
import { callRemote, type FetchLike, type RemoteCallInit } from './remote-call.js';
import { renderFile } from './verify.js';

export { bodyDigest, remoteToken } from './prompt-wire.js';

/** 服务侧 `/admin/prompts` 的响应（只取用得到的字段） */
interface ReloadResponse {
  ok?: boolean;
  changed?: Array<{ agent?: string; before?: string; after?: string }>;
  unchanged?: string[];
  error?: string;
}

export interface PreflightRow {
  readonly target: string;
  readonly agent: string;
  readonly file: string;
  /** `remote.prompts` 指向的那个文件的正文 digest（服务实际会加载的那份） */
  readonly local: string;
  /** 服务 `/admin/prompts` 报的 digest */
  readonly remote: string | undefined;
  /**
   * harness 资产（`agents/<id>.md` 或已发现的 `AssetSet`）**正文** digest。
   * `undefined` = harness 里根本没有这个 agent —— 映射指向了仓库外的另一份提示词。
   */
  readonly asset: string | undefined;
  /** 两步对账都过：服务 = 映射文件 **且** 映射文件 = harness 资产 */
  readonly ok: boolean;
}

export interface PreflightResult {
  readonly ok: boolean;
  readonly rows: readonly PreflightRow[];
}

export interface RemoteStagerOptions {
  readonly config: HarnessConfig;
  readonly remote: RemoteConfig;
  /** 测试注入 */
  readonly fetchImpl?: FetchLike;
  /** 测试注入（避免真起服务） */
  readonly env?: NodeJS.ProcessEnv;
  /**
   * 单次请求的超时（毫秒，默认 15s）。
   *
   * 必须有：`fetch` 在没有 signal 时不会自己放弃一个「连上了但永远不回」的连接
   * （TCP 层的 keepalive 可能挂几十分钟）。而远程 stage 一旦挂住，锁定、心跳、
   * 用户看到的都只是「卡住了」—— 比报错难查得多。
   */
  readonly timeoutMs?: number | undefined;
  /** 取消信号（SIGINT 时由调用方传） */
  readonly signal?: AbortSignal | undefined;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_RETRIES = 2;

export class RemoteStager {
  readonly #config: HarnessConfig;
  readonly #remote: RemoteConfig;
  readonly #fetch: FetchLike;
  readonly #env: NodeJS.ProcessEnv;
  readonly #timeoutMs: number;
  readonly #signal: AbortSignal | undefined;
  /** 判据 1（影子期线上不变）。**只在配了变体时存在** —— 单槽模式下改线上就是它的工作 */
  readonly #guard: PublishedGuard | undefined;

  constructor(opts: RemoteStagerOptions) {
    this.#config = opts.config;
    this.#remote = opts.remote;
    this.#fetch = opts.fetchImpl ?? ((url, init) => fetch(url, init));
    this.#env = opts.env ?? process.env;
    this.#timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#signal = opts.signal;
    this.#guard =
      opts.remote.variant === undefined
        ? undefined
        : new PublishedGuard(() => readTable(this.#wire(), undefined));
    // 凭据**惰性取**：构造时就要 token 的话，「allowStaging 没开」的用户会先看到
    // 「缺少凭据」—— 于是他去配 token，配完才被告知这条路本来就不许走
  }

  /** 判据 1 的读写出口。`undefined` = 没配变体，这条判据不适用 */
  get online(): PublishedGuard | undefined {
    return this.#guard;
  }

  get remote(): RemoteConfig {
    return this.#remote;
  }

  /**
   * 预检：**三方对账** —— 服务报的 digest = `remote.prompts` 指向的文件 = harness 资产。
   *
   * 只比前两者是不够的：`remote.prompts` 完全可以指向仓库外的另一份提示词（或一份忘了
   * 同步的旧副本），那时「服务 = 映射文件」成立，但被评测的正文根本不是 `agents/<id>.md`
   * 里那一份 —— 于是 RSI 改 A、评 B，通过率变化与提案无关。这种状态下开始一轮 RSI，
   * 基线本身就是个谎。
   *
   * @param assets 已发现的资产集（CLI 手里就有）。不给时退化成读 `agents/<id>.md`；
   *   那条路径只认最朴素的文件布局（`agents/<dir>/AGENT.md` 不在其中），所以生产调用点
   *   一律传 assets。
   */
  async preflight(assets?: AssetSet): Promise<PreflightResult> {
    // GET 是幂等的：一次 502 / 连接重置不该让整轮 RSI 直接失败
    // 配了变体时读的是**那一套**：三方对账的三方是「服务报的 = 映射文件 = harness 资产」，
    // 而配了变体之后服务此时跑着的（对影子租户而言）就是变体表
    const remoteDigests = await readTable(this.#wire(), this.#remote.variant);
    // 判据 1 的基线在**任何写之前**钉住；幂等，stage 起手还会再调一次
    await this.#guard?.pin();

    const rows: PreflightRow[] = [];
    for (const [target, file] of Object.entries(this.#remote.prompts)) {
      const agent = target.slice('agent:'.length);
      // 两份本地文件都用**正文**口径：服务端算的是 frontmatter 之后的正文，
      // `util/hash.ts` 的整文件指纹在这里会把「只是 frontmatter 不同」误报成漂移
      const local = bodyDigest(readBody(file));
      const remote = remoteDigests.get(agent);
      const asset = this.#assetDigest(assets, target, agent);
      rows.push({
        target,
        agent,
        file,
        local,
        remote,
        asset,
        ok: remote === local && asset === local,
      });
    }
    return { ok: rows.every((r) => r.ok), rows };
  }

  /**
   * harness 资产的**正文** digest；资产集与 `agents/<agent>.md` 都没有 ⇒ undefined。
   *
   * 先按 `agent:<id>` 在资产集里找（资产名优先，`agents/<dir>/AGENT.md` 这类布局也在内）；
   * 找不到再按文件名兜底 —— frontmatter 里的 `name` 与文件名不同时，资产集里是另一个
   * 键，而「服务读的那个文件」仍叫 `agents/<id>.md`。
   */
  #assetDigest(assets: AssetSet | undefined, target: string, agent: string): string | undefined {
    const found = assets === undefined ? undefined : findAsset(assets, target);
    if (found !== undefined) return bodyDigest(found.body);
    const file = join(this.#config.agentsDir, `${agent}.md`);
    return existsSync(file) ? bodyDigest(readBody(file)) : undefined;
  }

  /**
   * 把候选写到盘上、推到远端并重载。返回的 `restore` **必须**在 finally 里调用。
   *
   * `patched` 里已经有补丁之后的正文（`applyPatch` 的产物），所以这里不再算补丁 ——
   * 只负责「把它变成远端能读到的东西」。
   *
   * 三个动作的顺序是有讲究的：**本地写**（作者副本，也是 pending 记录的锚点）→
   * **推远端**（跨机部署下唯一能让服务看见候选的动作）→ **重载** → **核对 digest**。
   * 最后那步是这里最贵的经验：只做前三步时，若 `remote.prompts` 指向的不是服务读的
   * 那份文件（跨机部署的常态），重载会成功、服务会照旧跑旧提示词 —— 于是验证测的是
   * 旧版本，涨点是噪声，而账本上写着「已采纳」。把「候选真的生效了」变成断言，
   * 这种沉默失败就没法再冒充成功。
   */
  async stage(
    proposal: Proposal,
    patched: AssetSet,
  ): Promise<{ restore(): Promise<void>; before: string; after: string }> {
    const target = proposal.patch.target;
    const file = this.#remote.prompts[target];
    if (file === undefined) {
      throw new HarnessError(
        'rsi.no_signal',
        `提案目标是 ${target}，但配置里的 remote.prompts 没为它指定文件 —— ` +
          '候选无法被远程看见。要么给它加一条映射，要么把这类提案排除在 --remote 之外',
      );
    }
    const body = bodyOf(patched, target);
    const before = bodyDigest(readBody(file));
    // 判据 1 的基线：必须在**写之前**（幂等，预检已经钉过就只读一次）
    await this.#guard?.pin();
    const stage = beginPending(this.#config, {
      proposalId: proposal.id,
      target,
      file,
    });

    let remoteWritten = false;
    try {
      // `renderFile` 复用目标文件自己的 frontmatter —— 远端文件可能带 description
      // 之类的字段，重写正文时把它们抹掉会让「只是改了措辞」变成「顺手删了元数据」
      const text = renderFile(file, body);
      atomicWrite(file, text);
      await this.#putPrompt(target, text);
      remoteWritten = true;
      await this.#reload();
      await this.#assertLive(target, bodyDigest(body));
      // 判据 1 必须紧跟每一次写：变体名/前缀配错时 assertLive 依然会通过
      // （它读的就是被写坏的那张表），只有这一条能把「线上被顺带改掉」抓出来
      await this.#guard?.check();
    } catch (err) {
      await this.#abortStage(stage, remoteWritten);
      throw err;
    }

    return {
      before,
      after: bodyDigest(body),
      restore: async () => {
        restoreFromPending(stage);
        // 顺序：先还原文件、再推回远端、重载、核对，最后删记录。删记录放最后，是为了
        // 「重载失败」时下次启动还能再还原一次（幂等），而不是留下一个「记录没了、
        // 远端还是候选」的状态
        await this.#putPrompt(target, readFileSync(file, 'utf8'));
        await this.#reload();
        await this.#assertLive(target, before);
        await this.#guard?.check();
        finishPending(this.#config, stage);
      },
    };
  }

  /**
   * 把当前资产推到远端（采纳之后 / 预检发现漂移且用户要求对齐时）。
   *
   * **全或全不**：先把要写的内容全部算出来，再统一写；中途有一次失败就把已经写过的
   * 文件回滚成原内容，并重载一次让服务与盘一致。留下「一半新、一半旧」比整体失败更糟：
   * 服务跑着一份谁也没验证过、也不会被任何账本记录的组合。
   */
  async push(assets: AssetSet, opts: { readonly force?: boolean } = {}): Promise<void> {
    const plans: { target: string; file: string; next: string; prev: string }[] = [];
    for (const [target, file] of Object.entries(this.#remote.prompts)) {
      const next = renderFile(file, bodyOf(assets, target));
      const prev = readFileSync(file, 'utf8');
      // force：连「本地映射文件已经等于资产」的也 PUT。发布到另一个槽时映射文件
      // 往往早就被上一槽的推送对齐了，只比本地差异会一个请求都不发（静默不发布）
      if (next !== prev || opts.force === true) plans.push({ target, file, next, prev });
    }
    if (plans.length === 0) return;

    // 配了变体时 push 写的是影子槽，线上同样不该动 —— 基线同样要在写之前钉住
    await this.#guard?.pin();
    const written: typeof plans = [];
    try {
      for (const plan of plans) {
        if (plan.next !== plan.prev) atomicWrite(plan.file, plan.next);
        written.push(plan);
        await this.#putPrompt(plan.target, plan.next);
      }
    } catch (err) {
      for (const plan of written.reverse()) {
        try {
          atomicWrite(plan.file, plan.prev);
          await this.#putPrompt(plan.target, plan.prev);
        } catch {
          // 回滚失败只可能让情况更接近「全旧」，继续尝试剩下的
        }
      }
      await this.#reload().catch(() => undefined);
      throw new HarnessError(
        'config.invalid',
        `推送资产到远端时第 ${written.length + 1}/${plans.length} 个文件写失败：` +
          `${err instanceof Error ? err.message : String(err)}。` +
          '已把写过的文件回滚并重载 —— 远端仍是推送前那一份',
      );
    }
    await this.#reload();
    // 推送也算一次「远端应当变了」：同样核对，否则采纳记录会写着一个没上线的版本
    for (const plan of plans) {
      await this.#assertLive(plan.target, bodyDigest(bodyOf(assets, plan.target)));
    }
    await this.#guard?.check();
  }

  /**
   * 上次崩在「写盘之后、判定之前」时，把文件还原并把远端拉回旧版本。
   *
   * 返回一句人话（写进日志/账本），没有待回收的返回 `undefined`。
   */
  async recoverPending(): Promise<string | undefined> {
    const stage = readPending(this.#config);
    if (stage === undefined) return undefined;
    restoreFromPending(stage);
    try {
      await this.#putPrompt(stage.target, readFileSync(stage.file, 'utf8'));
      await this.#reload();
    } catch (err) {
      // 文件已还原但远端多半还跑着候选 —— 保留记录，下次再试。宁可每次都报错，
      // 也不要「清掉记录、假装没事」
      throw new HarnessError(
        'rsi.bad_record',
        `回收了 ${stage.file} 的内容，但重载失败（${err instanceof Error ? err.message : String(err)}）。` +
          '远端可能仍在使用未验证的提示词 —— 服务恢复后再跑一次 rsi 即可自动完成',
      );
    }
    finishPending(this.#config, stage);
    return `回收了一个未完成验证的远程改动：${stage.target}（提案 ${stage.proposalId}）已还原并重载`;
  }

  /**
   * @param remoteWritten 候选是否已经推到了远端。`false` 时远端从未改变 —— 那就没有
   *   「还原远端」和「再重载一次」可做，而 pending 记录也该清掉：它存在的前提是
   *   「远端可能停在候选上」，这里不成立。写反了会留下一条永远回收不掉的记录。
   */
  async #abortStage(stage: ReturnType<typeof beginPending>, remoteWritten: boolean): Promise<void> {
    try {
      restoreFromPending(stage);
      if (remoteWritten) {
        await this.#putPrompt(stage.target, readFileSync(stage.file, 'utf8'));
        await this.#reload();
      }
      finishPending(this.#config, stage);
    } catch {
      // 还原失败时**保留** pending 记录：下次启动会再试。这里吞掉是因为原始错误
      // （写盘/重载失败）才是调用方需要的；pending 的存在会在下一次 rsi 时报出来
    }
  }

  /**
   * 提示词那两件事（写过去、确认生效）在 `prompt-wire.ts`：它们只依赖「能发请求」，
   * 与这个类的锁 / pending / 重载计数无关。这里只搭一根线。
   */
  #wire(): PromptWire {
    return {
      remote: this.#remote,
      retries: DEFAULT_RETRIES,
      call: <T>(path: string, init: RemoteCallInit) => this.#call<T>(path, init),
    };
  }

  async #putPrompt(target: string, text: string): Promise<void> {
    await putPrompt(this.#wire(), target, text);
  }

  async #assertLive(target: string, expected: string | undefined): Promise<void> {
    await assertLive(this.#wire(), target, expected);
  }

  async #reload(): Promise<void> {
    // POST 不重试：第一次可能已经生效、只是响应丢了。重试成功与「第一次就成功」
    // 在服务端看起来一样（重载是幂等的），但**报错**的语义完全不同 —— 宁可让它
    // 报一次「重载失败」，也不要让调用方以为「重试之后才成功」而去做第二次写盘。
    const res = await this.#call<ReloadResponse>(this.#remote.reloadPath, { method: 'POST' });
    if (res.ok !== true) {
      throw new HarnessError('rsi.no_signal', `远端拒绝重载：${res.error ?? '（没有给出原因）'}`);
    }
  }

  /** 所有远程调用都走 `remote-call.ts`：超时/取消/按幂等性重试的判据只有一处 */
  #call<T>(path: string, init: RemoteCallInit): Promise<T> {
    return callRemote<T>(
      {
        fetch: this.#fetch,
        token: () => remoteToken(this.#remote, this.#env),
        timeoutMs: this.#timeoutMs,
        ...(this.#signal !== undefined ? { signal: this.#signal } : {}),
      },
      this.#remote.url,
      path,
      init,
    );
  }
}

/** 从资产集里取正文 —— `findAsset`，与预检同一个查找（键：`agent:<名>` / `skill:<名>`） */
function bodyOf(assets: AssetSet, target: string): string {
  const found = findAsset(assets, target);
  if (!found) throw new HarnessError('asset.missing', `资产集里没有 "${target}"`);
  return found.body;
}
