/** 报告详情：指标、业务域分片与逐条用例 */
import { api } from '../api.js';
import { CasesPanel } from '../cases.js';
import { DetailHead, Loadable } from '../common.js';
import { useResource } from '../context.js';
import { money, passFit, pct, tok, when } from '../format.js';
import { Fragment, html } from '../html.js';
import { navigate } from '../router.js';
import type { RunDetailResponse } from '../types.js';
import { Bar, Card, Cards, Panel, Table } from '../ui.js';
import { LoopBacklinks } from './backlinks.js';

export function RunView({ name }: { name: string }) {
  const res = useResource(
    () => api<RunDetailResponse>(`/api/reports/${encodeURIComponent(name)}`),
    [name],
  );
  return html`<${Loadable}
    res=${res}
    render=${(data: RunDetailResponse) => {
      const r = data.run;
      const slices = data.raw?.slices ?? [];
      const meta = [
        r.agent || '未记 agent',
        r.model || '未记模型',
        r.finishedAt ? when(r.finishedAt) : '未记结束时间',
        `schema v${r.schemaVersion}`,
      ].join(' · ');
      return html`<${Fragment}>
        <${DetailHead}
          title=${r.name}
          meta=${meta}
          backHref="#/runs"
          backLabel="返回列表"
          actions=${html`<button
            class="ghost"
            onClick=${() => navigate(`#/compare?b=${encodeURIComponent(r.name)}`)}
          >和上一次比</button>`}
        />
        <${LoopBacklinks} report=${r.name} />
        <${Cards}>
          <${Card}
            label="通过率"
            value=${pct(r.passRate)}
            hint=${passFit(r)}
            tone=${r.passRate >= 1 ? 'ok' : r.passRate >= 0.6 ? 'warn' : 'bad'}
          />
          <${Card} label="token" value=${tok(r.tokens)} hint="整轮累计" />
          <${Card}
            label="成本"
            value=${money(r.costUsd)}
            hint=${r.costKnown ? '' : '模型未定价 —— 这是「不知道」不是 0'}
          />
          <${Card}
            label="路由准确率"
            value=${r.routeAccuracy === undefined ? '—' : pct(r.routeAccuracy)}
            hint=${r.routeCases === undefined ? '' : `${r.routeCases} 条声明了 route`}
          />
          <${Card}
            label="资产指纹"
            value=${r.assetsFingerprint ? r.assetsFingerprint.slice(0, 12) : '—'}
            hint="跑这一份时的资产"
          />
        </${Cards}>

        ${
          slices.length > 0
            ? html`<${Panel}
              title="业务域"
              hint=${`${slices.length} 个域 · 按用例数排序`}
              flush=${true}
            >
              <${Table}
                headers=${[
                  '域',
                  { label: '通过', cls: 'num' },
                  { label: '用例', cls: 'num' },
                  { label: '通过率', cls: 'num' },
                  '',
                ]}
                rows=${slices.map((s) => [
                  s.tag,
                  { text: s.passed, num: true },
                  { text: s.total, num: true },
                  {
                    text: pct(s.passRate),
                    num: true,
                    cls: s.passRate >= 1 ? 'ok' : s.passRate < 0.6 ? 'bad' : '',
                  },
                  html`<div class="slice-bar"><${Bar} rate=${s.passRate} /></div>`,
                ])}
              />`
            : null
        }

        <${CasesPanel} cases=${r.cases} rawCases=${data.raw?.cases} />

        ${
          !data.rawAvailable
            ? html`<${Panel}
              title="原件已不在"
              hint="库里只有摘要，报告文件已从磁盘移除 —— 逐条明细来自入库时的拷贝"
            >
              <p class="muted">
                这不是错误：回填之后删掉 .workspace/reports/ 是允许的，库里的读数仍然可查。
              </p>
            </${Panel}>`
            : null
        }
      </${Fragment}>`;
    }}
  />`;
}
