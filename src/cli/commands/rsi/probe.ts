import { runProbes } from '../../../rsi/probe/probe.js';
import { boolFlag } from '../../args.js';
import type { CliContext } from '../../context.js';
import { json, say } from '../../render/output.js';

/**
 * `harness rsi probe` —— 把判定链在一组固定输入上跑一遍，逐条核对结论。
 *
 * 三条刻意的性质：
 *
 * 1. **不需要模型凭据**。它判的是「给定两份报告，这套判据放不放行」，与模型无关。
 *    放在 `requireModel` 之前，理由与 `doctor` 相同：诊断工具不该被它要诊断的
 *    那件事锁在门外。
 * 2. **不需要工程**。`--root` 只用于 CLI 统一解析，探针不读资产、不读 evals ——
 *    所以它在**部署产物**（`/app/dist`）上跑出来的结论，与 CI 里那份源码
 *    应当完全一致。不一致就说明打包/编译出了问题，那也是要查的事。
 * 3. **有失败就退出码 1**。与 `lock check` 同一口径：这是一条判据，不是一份报告。
 */
export function probeCommand(ctx: CliContext): number {
  const report = runProbes();
  if (boolFlag(ctx.flags, 'json')) json(report);
  else {
    for (const row of report.rows) {
      const mark = row.ok ? 'ok  ' : 'FAIL';
      const got = row.got ?? '抛异常';
      say(`${mark} ${row.id}（期望 ${row.expect}，实得 ${got}）`);
      say(`     ${row.reason}`);
    }
    say('');
    say(
      report.failed === 0
        ? `结论: ${report.rows.length} 条全过，判定链在这批输入上的结论与预期一致`
        : `结论: ${report.failed} / ${report.rows.length} 条不符 —— 用户看到的结论会变`,
    );
    if (report.failed > 0) {
      say('失败条目的 why 写着它钉的是哪件事：先读那一句，再改代码。');
    }
  }
  return report.failed === 0 ? 0 : 1;
}
