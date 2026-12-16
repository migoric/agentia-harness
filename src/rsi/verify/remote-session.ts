/**
 * 远程舞台的**装配**：把「配置 + 覆盖项」接成可用的 runner / stage / push。
 *
 * 从 `cli/remote/remote-stage.ts` 抽出来的理由只有一个：服务端（Web 闭环与 job runner）
 * 也要装配同一件东西，而 CLI 层带着命令行旗标与 `CliContext`，服务端用不了。装配顺序
 * 是这个模块的契约（与 CLI 处理 `--remote` 时逐位一致）：
 *
 *   回收旧 pending（先把可能残留的未验证改动还原）→ 检查 allowStaging →
 *   预检三方对账 →（可选）推送并对账 → 造 runner 与 stage
 *
 * 回收排在最前面是刻意的：上一轮崩在「写盘之后」，盘上可能有一个**没被验证过**的
 * 提示词。这时哪怕接着把 `allowStaging` 关掉了，也得先把它还原回去 —— 安全动作
 * 不该被开关挡住。
 */
import type { AssetSet } from '../../assets/types.js';
import type { HarnessConfig, RemoteConfig } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import type { StageHook } from '../../rsi/types.js';
import type { CaseRunner } from '../../run/case-runner.js';
import { createRemoteRunner } from '../../run/remote/remote.js';
import { type PreflightRow, RemoteStager, remoteToken } from './remote.js';
import type { FetchLike } from './remote-call.js';

export interface RemoteStage {
  readonly runner: CaseRunner;
  readonly stage: StageHook;
  /** 采纳之后把资产推到远端（否则服务还跑着旧提示词） */
  push(assets: AssetSet): Promise<void>;
  /**
   * 这个目标在远端有没有文件可写。
   *
   * 归因一旦能精确到技能（服务报 `toolCalls`），提案就会指向 skill —— 而服务端目前
   * 只外置了 agent 的系统提示词。这类提案必须在**跑评测之前**拒掉：否则验完一轮
   * 才发现 stage 抛「没为它指定文件」，钱已经花了，而通过率是假的。
   */
  canStage(target: string): boolean;
  /**
   * 判据 1 的读数（影子期线上不受影响）：起手「已钉住」与收工「全程未变」各一行。
   * 没配 `remote.variant` 时是 `undefined` —— 那时改线上就是这条路的工作，这条判据不适用。
   */
  onlineNote(): string | undefined;
  /** 收工核对：线上摘要变了就抛，没变返回那一行读数 */
  verifyOnline(): Promise<string | undefined>;
}

/**
 * 远程覆盖项（job 参数 / 闭环参数 / Web 表单同一套形状）。
 *
 * `{}`（或 `true`）= 原样用 `config.remote`；给了 `url` / `variant` 就只覆盖那一项 ——
 * 同一套映射、临时指到另一台验证机或另一个影子槽是常见需求。
 */
export interface RemoteSpec {
  readonly url?: string | undefined;
  /** 对方会不会带回世界快照（CLI 的 `--remote-world`） */
  readonly world?: boolean | undefined;
  /** 写到服务的哪个变体槽（`variants.<name>`）；不给 = 已发布那份 */
  readonly variant?: string | undefined;
  /** 预检发现漂移时是否先用本地资产覆盖远端（CLI 的 `--sync-remote`） */
  readonly sync?: boolean | undefined;
}

const VARIANT_RE = /^[a-z][a-z0-9_-]{0,31}$/i;

function bad(message: string): never {
  throw new HarnessError('control.invalid', message);
}

/**
 * 归一化 `remote` 参数：`true` / `{}` / `"http://…"` / `{url?, world?, variant?, sync?}`。
 * `false` / `undefined` = 不连远端（返回 `undefined`）。未知键与非法值直接拒 —— 参数
 * 写错却静默落到「本地评测」是这里最贵的一种错。
 */
export function normalizeRemoteSpec(raw: unknown): RemoteSpec | undefined {
  if (raw === undefined || raw === false) return undefined;
  if (raw === true) return {};
  if (typeof raw === 'string') {
    const url = raw.trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(url) || /\s/.test(url)) {
      bad(`remote 地址应是 http(s) 地址（收到 ${JSON.stringify(raw)}）`);
    }
    return { url };
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    bad('remote 只能是 true、http(s) 地址，或 { url?, world?, variant?, sync? }');
  }
  const o = raw as Record<string, unknown>;
  for (const key of Object.keys(o)) {
    if (!['url', 'world', 'variant', 'sync'].includes(key)) {
      bad(`remote 里不认识 "${key}"（可用: url, world, variant, sync）`);
    }
  }
  const out: { -readonly [K in keyof RemoteSpec]: RemoteSpec[K] } = {};
  if (o.url !== undefined) {
    if (typeof o.url !== 'string' || !/^https?:\/\//i.test(o.url.trim()) || /\s/.test(o.url)) {
      bad('remote.url 应是 http(s) 地址');
    }
    out.url = o.url.trim().replace(/\/+$/, '');
  }
  for (const k of ['world', 'sync'] as const) {
    if (o[k] !== undefined) {
      if (typeof o[k] !== 'boolean') bad(`remote.${k} 必须是布尔值`);
      out[k] = o[k] as boolean;
    }
  }
  if (o.variant !== undefined) {
    if (typeof o.variant !== 'string' || !VARIANT_RE.test(o.variant.trim())) {
      bad('remote.variant 应是字母开头的字母/数字/下划线/连字符（≤ 32 字符）');
    }
    out.variant = o.variant.trim();
  }
  return out;
}

/** 把覆盖项合进 `config.remote`；配置里没有 remote 段就报清楚原因 */
export function resolveRemote(config: HarnessConfig, spec: RemoteSpec): RemoteConfig {
  const base = config.remote;
  if (base === undefined) {
    throw new HarnessError(
      'config.invalid',
      '配置里没有 "remote" 段。连远端需要知道「资产目标 → 服务读的那个文件」的映射，' +
        '否则改的东西到不了远端。见 docs/rsi.md「配置 remote」',
    );
  }
  const url = spec.url ?? base.url;
  const variant = spec.variant ?? base.variant;
  return {
    ...base,
    url: url.replace(/\/+$/, ''),
    ...(variant !== undefined ? { variant } : {}),
  };
}

export interface PushRemoteOptions {
  readonly config: HarnessConfig;
  readonly assets: AssetSet;
  readonly spec: RemoteSpec;
  /** 本地映射文件已经等于资产也照样 PUT（发布/回滚是显式推送，不能变成静默 no-op） */
  readonly force?: boolean | undefined;
  readonly onNote?: ((message: string) => void) | undefined;
  readonly fetchImpl?: FetchLike | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

/**
 * 只推送资产到远端并按覆盖项选表（发布 / 回滚用）。
 *
 * 不走预检：回滚时远端盘上可能正是**要被回滚掉**的候选，预检必然报「不一致」。
 * 推送本身全或全不 + 重载 + digest 复核（见 `RemoteStager.push`），它才是这一步的保证。
 */
export async function pushRemoteAssets(opts: PushRemoteOptions): Promise<RemoteConfig> {
  const remote = resolveRemote(opts.config, opts.spec);
  const stager = new RemoteStager({
    config: opts.config,
    remote,
    ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.env !== undefined ? { env: opts.env } : {}),
  });
  const recovered = await stager.recoverPending();
  if (recovered !== undefined) opts.onNote?.(recovered);
  await stager.push(opts.assets, opts.force === true ? { force: true } : {});
  return remote;
}

export interface OpenRemoteOptions {
  readonly config: HarnessConfig;
  readonly assets: AssetSet;
  readonly spec: RemoteSpec;
  /**
   * @param needsStaging 是否需要「把候选写进服务」。只读检查（regress / 纯评测）传 false：
   *   关掉 `allowStaging` 那道门不挡只读路径 —— 那道门是给「写」签字的，不是给「读」的。
   */
  readonly needsStaging?: boolean | undefined;
  readonly onNote?: ((message: string) => void) | undefined;
  /** 测试注入 */
  readonly fetchImpl?: FetchLike | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly signal?: AbortSignal | undefined;
}

export async function openRemoteStage(opts: OpenRemoteOptions): Promise<RemoteStage> {
  const remote = resolveRemote(opts.config, opts.spec);
  const stager = new RemoteStager({
    config: opts.config,
    remote,
    ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
  });

  const recovered = await stager.recoverPending();
  if (recovered !== undefined) opts.onNote?.(recovered);

  if ((opts.needsStaging ?? true) && !remote.allowStaging) {
    throw new HarnessError(
      'config.invalid',
      '远程验证会把**候选提示词写进服务并在验证期间对外提供** —— 这是机制固有的暴露面，' +
        '因为服务只有一份活的提示词。确认目标服务是评测/预发实例后，在配置里写 ' +
        '"remote": { "allowStaging": true }。' +
        '（如果它真的是线上服务，请用另一套部署跑 RSI，别在这里开）',
    );
  }

  // 三方对账：服务读的那份 = 映射文件 = harness 资产。少比最后一段，就可能出现
  // 「RSI 改的是 agents/x.md，评测跑的是映射指向的另一份」—— 那种状态下通过率变化
  // 与提案无关，而报告里一点异常都看不出来
  const pre = await stager.preflight(opts.assets);
  if (!pre.ok) {
    const refusal = preflightRefusal(pre.rows);
    // 「harness 里没有这个 agent」sync 也补不上（没有正文可推），必须修映射
    if (refusal.unfixable || opts.spec.sync !== true) {
      throw new HarnessError('config.invalid', refusal.message);
    }
    await stager.push(opts.assets);
    // 推完必须**复核**：push 只写有差异的文件，若映射文件本来就等于资产（差异在服务侧），
    // 它会一个文件都不写、也不重载 —— 不重新对账就会报「已覆盖」而服务还是旧的
    const after = await stager.preflight(opts.assets);
    if (!after.ok) {
      throw new HarnessError(
        'config.invalid',
        preflightRefusal(after.rows, { afterPush: true }).message,
      );
    }
    opts.onNote?.('已用本地资产覆盖远端（sync），并重载');
  }

  const token = remoteToken(remote, opts.env);
  const runner = createRemoteRunner({
    baseUrl: remote.url,
    token,
    ...(remote.agent !== undefined ? { agentId: remote.agent } : {}),
    skillNames: new Set(opts.assets.skills.map((s) => s.name)),
    ...(opts.spec.world === true ? { world: true } : {}),
    ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
  });

  return {
    runner,
    stage: async ({ proposal, patched }) => (await stager.stage(proposal, patched)).restore,
    push: (assets) => stager.push(assets),
    canStage: (target) => remote.prompts[target] !== undefined,
    onlineNote: () => stager.online?.pinnedNote(),
    verifyOnline: () => stager.online?.verify() ?? Promise.resolve(undefined),
  };
}

/**
 * 预检不通过时的**拒绝文案** —— 纯函数，因为这段字是使用者唯一能看到的诊断。
 *
 * 三个要点都只能靠措辞传达，所以它有独立的断言（`tests/cli/cli.test.ts`）：
 * 1. 说清是「哪两段不一致」（服务 vs 映射文件、harness 资产 vs 映射文件），否则人会去
 *    sync 一段本来已经一致的文件；
 * 2. 明确给出下一步（`sync` / 修映射）；
 * 3. harness 里缺资产时指出 sync 补不上 —— 那种情况必须修映射，推到一半才发现会更糟。
 */
export interface PreflightRefusal {
  readonly message: string;
  /** harness 里缺资产：没有正文可推，`sync` 解决不了 */
  readonly unfixable: boolean;
}

export function preflightRefusal(
  rows: readonly PreflightRow[],
  opts: { readonly afterPush?: boolean } = {},
): PreflightRefusal {
  const unfixable = rows.some((r) => r.asset === undefined);
  const header = '本地资产与将要评测的远端文件不是同一份，先 sync-remote 或修映射 ——';
  if (opts.afterPush === true) {
    return {
      unfixable,
      message: [
        '已把本地资产推到映射文件并重载，但服务报的 digest 仍不一致：',
        ...describeRows(rows),
        '服务可能没有真的重载，或者它读的不是这些映射文件 —— 先用 /admin/reload 与',
        '/admin/prompts 确认，再开始一轮 RSI。',
      ].join('\n'),
    };
  }
  if (unfixable) {
    return {
      unfixable,
      message: [
        header,
        '其中有些 agent 在 harness 里没有资产文件（映射指向了仓库外的提示词，改哪份都说不清）：',
        ...describeRows(rows),
        'sync-remote 补不上这一类：先修 remote.prompts 映射，或补上 agents/<id>.md。',
      ].join('\n'),
    };
  }
  return {
    unfixable,
    message: [
      header,
      '在这种状态下跑 RSI，基线不是当前资产跑出来的，于是「通过率涨了」可能只是两边本来就不一样：',
      ...describeRows(rows),
      '确认要用本地这份覆盖远端，就加 --sync-remote（会写文件 + 重载；Web 端对应 remote.sync）。',
    ].join('\n'),
  };
}

/** 预检的差异行：把「哪一段对不上」分开写，否则人会去 sync 一段本来已经一致的 */
function describeRows(rows: readonly PreflightRow[]): string[] {
  const out: string[] = [];
  for (const r of rows) {
    if (r.remote !== r.local) {
      out.push(
        `  ${r.target}: 映射文件 ${r.local} / 服务 ${r.remote ?? '（该 agent 没有文件提示词）'}` +
          `\n    文件 ${r.file}`,
      );
    }
    if (r.asset !== r.local) {
      out.push(
        `  ${r.target}: harness 资产 ${r.asset ?? '（agents/ 里没有这个 agent）'} / ` +
          `映射文件 ${r.local}\n    文件 ${r.file}`,
      );
    }
  }
  return out;
}
