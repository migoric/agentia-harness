/** 操作台 · 审批：待批提案列表 / 批准 / 拒绝（卡片与闭环页内嵌共用） */
import { useContext } from 'preact/hooks';
import { api } from '../api.js';
import { Loadable } from '../common.js';
import { AppContext, useResource } from '../context.js';
import { html } from '../html.js';
import { Panel, Pill } from '../ui.js';
import { ApprovalItems, type ApprovalView } from './approval-items.js';
import type { LoopResponse } from './loop-parts.js';

interface ApprovalsData {
  readonly records: readonly ApprovalView[];
  readonly corrupt: number;
  readonly workerRunning: boolean;
}

/** 待批提案 → 所属闭环运行（只可能是正在等待审批的那条） */
export function awaitingLoopMap(loop: LoopResponse | null | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const r of loop?.runs ?? []) {
    if (r.status !== 'awaiting_approval') continue;
    const ids = new Set<string>(r.pendingIds ?? []);
    for (const s of r.stages) for (const id of s.pendingIds ?? []) ids.add(id);
    for (const id of ids) map.set(id, r.id);
  }
  return map;
}

export function OpsApprovalsView() {
  const { refresh } = useContext(AppContext);
  const res = useResource(async () => {
    const [list, loop] = await Promise.all([
      api<ApprovalsData>('/api/approvals'),
      api<LoopResponse>('/api/loop').catch(() => null),
    ]);
    return { list, loopOf: awaitingLoopMap(loop) };
  }, []);

  return html`<div class="stack">
    <${Panel}
      title="待批提案"
      hint="rsi --require-approval 拦下的变更：批准会走与 CLI 相同的落盘函数与工作区锁"
    >
      <${Loadable}
        res=${res}
        render=${({ list, loopOf }: { list: ApprovalsData; loopOf: Map<string, string> }) =>
          html`<div>
            <div class="chips">
              ${
                list.workerRunning
                  ? html`<${Pill} text="worker 正在运行（审批会等工作区锁）" kind="warn" />`
                  : null
              }
              ${
                list.corrupt > 0
                  ? html`<${Pill} text=${`${list.corrupt} 条坏记录被跳过`} kind="bad" />`
                  : null
              }
            </div>
            <${ApprovalItems}
              records=${list.records}
              loopOf=${loopOf}
              onActed=${refresh}
              hint=${list.records.length > 0 ? '批准后闭环会自动接着跑采纳后验证；全部拒绝则闭环停下' : undefined}
            />
          </div>`}
      />
    </${Panel}>
  </div>`;
}
