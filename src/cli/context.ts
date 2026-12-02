import { discoverAssets } from '../assets/discover.js';
import type { AssetSet } from '../assets/types.js';
import type { HarnessConfig } from '../config/index.js';
import type { Flags } from './args.js';
import { warn } from './render/output.js';

/**
 * 命令之间共享的上下文。
 *
 * 资产**每次命令重新发现**，不做进程内缓存：RSI 会在一次会话里改写磁盘（采纳），
 * 缓存一份就等于让后续命令看着旧文件干活，而那种偏差看起来会像「采纳没生效」。
 */
export interface CliContext {
  readonly root: string;
  readonly config: HarnessConfig;
  readonly flags: Flags;
  /** `--agent`；只在工程里有多个 agent 时需要 */
  readonly agent: string | undefined;
  /**
   * 这条命令会不会在本地调模型 —— 也就是**需不需要凭据**。
   *
   * 由 `cli.ts` 统一判定（它知道子命令与 `--remote`），但**检查动作由命令自己做**：
   * 凭据闸必须排在「命令自己的用法校验」之后，否则 `--rounds 0` 会先被告知「缺 key」，
   * 人配完 key 才发现参数还是错的。见 `cli/require-model.ts`。
   */
  readonly needsModel: boolean;
}

/** 已说过的警告（按文本去重）：一条命令里资产会被发现多次，同一句话不该刷屏 */
const spoken = new Set<string>();

export function assetsOf(ctx: CliContext): AssetSet {
  // `tools` 必须一起扫：工具桩是**环境**（订单库、库存），少了它，一条写了
  // `expect_effects` 的用例在 CLI 上会被判成「工程里没有桩」而拒绝 —— 而桩就在
  // `tools/*.json` 里，人只会以为自己写错了。RSI 两侧（扫/改后重扫）走的都是这里，
  // 所以指纹也一致
  const set = discoverAssets({
    skills: ctx.config.skillsDir,
    agents: ctx.config.agentsDir,
    tools: ctx.config.toolsDir,
  });
  // 加载期的警告在这里说一次：它们是「配置写成了另一个意思」，不打印就只剩静默的
  // 权限放大 / 空操作（见 `AssetSet.warnings`）
  for (const w of set.warnings ?? []) {
    if (spoken.has(w)) continue;
    spoken.add(w);
    warn(w);
  }
  return set;
}
