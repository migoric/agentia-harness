/**
 * `--remote` 的装配：把配置、预检、崩溃回收、runner 与 stage 钩子接成一件东西。
 *
 * 放在 CLI 层而不是 `rsi/` 里，是因为它要读命令行与环境变量（凭据名、`--sync-remote`），
 * 而 `rsi/` 那层只该认识「已经解析好的配置」。顺序也是这里的重点：
 *
 *   回收旧 pending（先把可能残留的未验证改动还原）→ 检查 allowStaging →
 *   预检本地与远端一致 → 造 runner 与 stage
 *
 * 回收排在最前面是刻意的：上一轮崩在「写盘之后」，盘上可能有一个**没被验证过**的
 * 提示词。这时哪怕用户接着把 `allowStaging` 关掉了，也得先把它还原回去 —— 安全动作
 * 不该被开关挡住。
 */

import type { AssetSet } from '../../assets/types.js';
import { HarnessError } from '../../errors.js';
import type { StageHook } from '../../rsi/types.js';
import { type PreflightRow, RemoteStager, remoteToken } from '../../rsi/verify/remote.js';
import type { CaseRunner } from '../../run/case-runner.js';
import { createRemoteRunner } from '../../run/remote/remote.js';
import { boolFlag, strFlag } from '../args.js';
import { assetsOf, type CliContext } from '../context.js';
import { warn } from '../render/output.js';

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
 * @param opts.needsStaging 是否需要「把候选写进服务」。回归检查（`rsi regress`）只读，
 *   关掉这一项就不该被 `allowStaging` 挡住 —— 那道门是给「写」签字的，不是给「读」。
 */
export async function maybeRemoteStage(
  ctx: CliContext,
  opts: { needsStaging?: boolean } = {},
): Promise<RemoteStage | undefined> {
  const cliUrl = strFlag(ctx.flags, 'remote');
  if (cliUrl === undefined) return undefined;

  const base = ctx.config.remote;
  if (base === undefined) {
    throw new HarnessError(
      'config.invalid',
      '配置里没有 "remote" 段。`--remote` 需要知道「资产目标 → 服务读的那个文件」的映射，' +
        '否则改的东西到不了远端（这正是 rsi --remote 曾经结构性无效的原因）。' +
        '见 docs/rsi.md「配置 remote」',
    );
  }

  // 命令行给的地址覆盖配置文件里的：同一套映射、临时指到另一台验证机是常见需求
  const remote = { ...base, url: cliUrl.replace(/\/+$/, '') };
  const stager = new RemoteStager({ config: ctx.config, remote });

  const recovered = await stager.recoverPending();
  if (recovered !== undefined) warn(recovered);

  if ((opts.needsStaging ?? true) && !remote.allowStaging) {
    throw new HarnessError(
      'config.invalid',
      '远程验证会把**候选提示词写进服务并在验证期间对外提供** —— 这是机制固有的暴露面，' +
        '因为服务只有一份活的提示词。确认目标服务是评测/预发实例后，在配置里写 ' +
        '"remote": { "allowStaging": true }。' +
        '（如果它真的是线上服务，请用另一套部署跑 RSI，别在这里开）',
    );
  }

  const localAssets = assetsOf(ctx);
  // 三方对账：服务读的那份 = 映射文件 = harness 资产。少比最后一段，就可能出现
  // 「RSI 改的是 agents/x.md，评测跑的是映射指向的另一份」—— 那种状态下通过率变化
  // 与提案无关，而报告里一点异常都看不出来
  const pre = await stager.preflight(localAssets);
  if (!pre.ok) {
    const refusal = preflightRefusal(pre.rows);
    // 「harness 里没有这个 agent」sync-remote 也补不上（没有正文可推），必须修映射
    if (refusal.unfixable || !boolFlag(ctx.flags, 'sync-remote')) {
      throw new HarnessError('config.invalid', refusal.message);
    }
    await stager.push(localAssets);
    // 推完必须**复核**：push 只写有差异的文件，若映射文件本来就等于资产（差异在服务侧），
    // 它会一个文件都不写、也不重载 —— 不重新对账就会报「已覆盖」而服务还是旧的
    const after = await stager.preflight(localAssets);
    if (!after.ok) {
      throw new HarnessError(
        'config.invalid',
        preflightRefusal(after.rows, { afterPush: true }).message,
      );
    }
    warn('已用本地资产覆盖远端（--sync-remote），并重载');
  }

  const token = remoteToken(remote);
  const runner = createRemoteRunner({
    baseUrl: remote.url,
    token,
    ...(remote.agent !== undefined ? { agentId: remote.agent } : {}),
    // 服务只报「调了哪些 capability」，技能与 MCP 工具在 span 上同形：
    // 拿本地资产名单分栏，远程归因才能落到具体的技能文件上
    skillNames: new Set(localAssets.skills.map((s) => s.name)),
    // `--remote-world`：声明对方会带回世界快照。不给时带 expect_effects 的用例
    // 会被预检拒绝 —— 那比跑成一片红好，因为病因在配置而不是提示词
    ...(boolFlag(ctx.flags, 'remote-world') ? { world: true } : {}),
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
 * 三个要点都只能靠措辞传达，所以它有独立的断言（`tests/cli.test.ts`）：
 * 1. 说清是「哪两段不一致」（服务 vs 映射文件、harness 资产 vs 映射文件），否则人会去
 *    sync 一段本来已经一致的文件；
 * 2. 明确给出下一步（`--sync-remote` / 修映射）；
 * 3. harness 里缺资产时指出 sync-remote 补不上 —— 那种情况必须修映射，推到一半才发现
 *    会更糟。
 */
export interface PreflightRefusal {
  readonly message: string;
  /** harness 里缺资产：没有正文可推，`--sync-remote` 解决不了 */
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
      '确认要用本地这份覆盖远端，就加 --sync-remote（会写文件 + 重载）。',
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
