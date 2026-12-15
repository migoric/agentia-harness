/** 对象 → 所属闭环回链：从报告/轮次反查哪条闭环运行引用过它 */
import { api } from '../api.js';
import { useResource } from '../context.js';
import { html } from '../html.js';
import type { LoopResponse } from './loop-parts.js';

export function LoopBacklinks({ report, cycle }: { report?: string; cycle?: string }) {
  const res = useResource(() => api<LoopResponse>('/api/loop').catch(() => null), []);
  const runs = res.data?.runs ?? [];
  const hit = runs.filter((r) => {
    if (
      report !== undefined &&
      (r.baselineReport === report || r.stages.some((s) => s.report === report))
    ) {
      return true;
    }
    if (cycle !== undefined && r.stages.some((s) => s.cycleId === cycle)) return true;
    return false;
  });
  if (hit.length === 0) return null;
  return html`<div class="chips">
    <span class="hint">所属闭环</span>
    ${hit.map((r) => html`<a class="chip" href=${`#/loop/${encodeURIComponent(r.id)}`}>${r.id}</a>`)}
  </div>`;
}
