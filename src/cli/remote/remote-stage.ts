/**
 * `--remote` 的 CLI 装配：只负责读命令行旗标（`--remote` / `--sync-remote` /
 * `--remote-world`），真正的装配在 `rsi/verify/remote-session.ts` —— 服务端的 Web 闭环
 * 与 job runner 用的是同一个函数，两处不能各写一套顺序。
 */
import {
  openRemoteStage,
  preflightRefusal,
  type RemoteSpec,
  type RemoteStage,
} from '../../rsi/verify/remote-session.js';
import { boolFlag, strFlag } from '../args.js';
import { assetsOf, type CliContext } from '../context.js';
import { warn } from '../render/output.js';

export { preflightRefusal, type RemoteStage };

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
  const spec: RemoteSpec = {
    url: cliUrl.replace(/\/+$/, ''),
    ...(boolFlag(ctx.flags, 'sync-remote') ? { sync: true } : {}),
    ...(boolFlag(ctx.flags, 'remote-world') ? { world: true } : {}),
  };
  return openRemoteStage({
    config: ctx.config,
    assets: assetsOf(ctx),
    spec,
    ...(opts.needsStaging !== undefined ? { needsStaging: opts.needsStaging } : {}),
    onNote: warn,
  });
}
