/** 证据链页签：评测报告 → 两份对比 → RSI 轮次 → 决策账本（四个只读对象页同一条链） */
import { html } from '../html.js';
import { EVIDENCE_TABS } from '../router.js';

export function EvidenceTabs({ active }: { active: string }) {
  return html`<div class="chips evidence-tabs" role="tablist" aria-label="证据">
    <span class="hint">证据链</span>
    ${EVIDENCE_TABS.map(
      (t) => html`<a
        class="chip"
        role="tab"
        href=${t.href}
        aria-pressed=${active === t.route ? 'true' : 'false'}
      >${t.label}</a>`,
    )}
  </div>`;
}
