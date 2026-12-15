/** 总览：一屏回答「这一版资产跑得怎么样」 */

import { useContext, useMemo } from 'preact/hooks';
import { api } from '../api.js';
import { Spark, type SparkPoint } from '../chart.js';
import { Loadable } from '../common.js';
import { AppContext, useResource } from '../context.js';
import { bytes, money, passLabel, passLine, pct, tok, when } from '../format.js';
import { html } from '../html.js';
import { Icon } from '../icons.js';
import { navigate } from '../router.js';
import type { Overview, TrendPoint } from '../types.js';
import { Bar, Card, Cards, Empty, Kv, Panel, Readout } from '../ui.js';

function TrendPanel({ trend }: { trend: readonly TrendPoint[] }) {
  const { theme } = useContext(AppContext);
  const points = useMemo<SparkPoint[]>(
    () => trend.map((t) => ({ at: t.finishedAt, value: t.passRate })),
    [trend],
  );
  const empty = html`<${Panel} title="通过率走势" hint="暂无数据">
    <${Empty}
      title="还没有可画的走势"
      hint="跑一次评测，这条线就出来了。"
      cmd="harness eval --save"
    />
  </${Panel}>`;
  if (trend.length === 0) return empty;
  const first = trend[0];
  const latest = trend[trend.length - 1];
  if (!first || !latest) return empty;
  const delta = (latest.passRate - first.passRate) * 100;
  const avg = Math.round(trend.reduce((s, t) => s + t.tokens, 0) / trend.length);
  return html`<${Panel} title="通过率走势" hint=${`最近 ${trend.length} 次评测`}>
    <${Spark} points=${points} theme=${theme} />
    <${Readout}
      items=${[
        ['起点', pct(first.passRate)],
        ['现在', pct(latest.passRate), latest.passRate >= first.passRate ? 'ok' : 'bad'],
        ['变化', `${delta >= 0 ? '+' : ''}${delta.toFixed(1)}pt`, delta >= 0 ? 'ok' : 'bad'],
        ['token 均值', tok(avg)],
      ]}
    />
  </${Panel}>`;
}

function LastRunPanel({ last, reportCount }: { last: Overview['lastRun']; reportCount: number }) {
  if (!last) {
    return html`<${Panel} title="最近一次评测">
      <${Empty}
        title="还没有报告"
        hint="评测结果落在 .workspace/reports/，看板只读它。"
        cmd="harness eval --save"
      />
    </${Panel}>`;
  }
  return html`<${Panel} title="最近一次评测" hint=${when(last.finishedAt)}>
    <div class="run-head" onClick=${() => navigate(`#/runs/${encodeURIComponent(last.name)}`)}>
      <div class="run-name">${last.name}</div>
      <div class="meta">
        ${last.agent || '未记 agent'} · ${last.model || '未记模型'} · ${tok(last.tokens)} token · ${money(last.costUsd)}
      </div>
    </div>
    <div class="mt10"><${Bar} rate=${last.passRate} /></div>
    <div class="h mt8">${passLine(last)}</div>
    <div class="row-actions">
      <button class="ghost" onClick=${() => navigate(`#/runs/${encodeURIComponent(last.name)}`)}>
        看逐条用例 <${Icon} name="arrowRight" size=${13} />
      </button>
      ${
        reportCount > 1
          ? html`<button class="ghost" onClick=${() => navigate('#/compare')}>和上一次比</button>`
          : null
      }
    </div>
  </${Panel}>`;
}

function LastCyclePanel({ cycle }: { cycle: Overview['lastCycle'] }) {
  if (!cycle) {
    return html`<${Panel} title="最近一轮 RSI">
      <${Empty}
        title="还没有轮次"
        hint="RSI 每跑一轮会落一份记录，这里显示最近那份。"
        cmd="harness rsi --rounds 3"
      />
    </${Panel}>`;
  }
  return html`<${Panel} title="最近一轮 RSI" hint=${when(cycle.at)}>
    <${Kv}
      pairs=${[
        ['轮次', cycle.cycleId],
        ['验证 / 采纳', `${cycle.verified} / ${cycle.accepted}`],
        ['采纳的提案', cycle.acceptedIds.length ? cycle.acceptedIds.join(', ') : '无'],
        ['目标', cycle.targets.length ? cycle.targets.join(', ') : '—'],
        ['token', cycle.tokens === undefined || cycle.tokens === null ? '未知' : tok(cycle.tokens)],
        [
          '成本',
          cycle.costUsd === undefined || cycle.costUsd === null ? '未知' : money(cycle.costUsd),
        ],
      ]}
    />
    <div class="mt10">
      <button class="ghost" onClick=${() => navigate(`#/cycles/${encodeURIComponent(cycle.cycleId)}`)}>
        看这一轮的提案与门禁 <${Icon} name="arrowRight" size=${13} />
      </button>
    </div>
  </${Panel}>`;
}

function StatePanel({ o }: { o: Overview }) {
  const drift = o.assets.drift;
  return html`<${Panel}
    title="运行状态"
    hint="资产指纹变了但进程没重启时，评测证明的是旧资产"
  >
    <${Kv}
      pairs=${[
        ['资产指纹（进程）', o.assets.running],
        ['资产指纹（磁盘）', o.assets.onDisk === null ? '读不动' : o.assets.onDisk],
        ['漂移', drift === null ? '未知（磁盘读不动）' : drift ? '有漂移 · 该重启 serve' : '一致'],
        ['worker', o.worker?.running ? `在跑（pid ${o.worker.lock?.pid ?? '?'}）` : '空闲'],
        [
          '队列',
          `${o.queue?.queued ?? 0} / ${o.queue?.maxQueue ?? '?'} · ${o.queue?.running ? '有请求在跑' : '空闲'}`,
        ],
        [
          '读数后端',
          o.workspace.backend === 'postgres'
            ? `Postgres（schema ${o.workspace.schemaVersion ?? '?'}）`
            : '文件（.workspace）',
        ],
      ]}
    />
  </${Panel}>`;
}

export function OverviewView() {
  const res = useResource(async () => {
    const [o, trend] = await Promise.all([
      api<Overview>('/api/overview'),
      api<{ points: TrendPoint[] }>('/api/trend?limit=30'),
    ]);
    return { o, trend: trend.points ?? [] };
  }, []);
  return html`<${Loadable}
    res=${res}
    render=${({ o, trend }: { o: Overview; trend: TrendPoint[] }) => html`
      <${Cards}>
        <${Card}
          label="最新通过率"
          value=${o.lastRun ? pct(o.lastRun.passRate) : '—'}
          hint=${o.lastRun ? passLabel(o.lastRun) : '还没有评测记录'}
          tone=${o.lastRun ? (o.lastRun.passRate >= 1 ? 'ok' : o.lastRun.passRate >= 0.6 ? 'warn' : 'bad') : ''}
        />
        <${Card}
          label="评测报告"
          value=${o.counts.reports}
          hint=${`${o.counts.evals} 条用例 · ${o.workspace.backend === 'postgres' ? 'Postgres' : '文件后端'}`}
        />
        <${Card}
          label="RSI 轮次"
          value=${o.counts.cycles}
          hint=${o.lastCycle ? `最近：采纳 ${o.lastCycle.accepted} / 验证 ${o.lastCycle.verified}` : '还没跑过 rsi'}
        />
        <${Card}
          label="生效采纳"
          value=${o.counts.liveAccepted}
          hint="账本里未被回滚的采纳"
        />
        <${Card}
          label="预算窗口"
          value=${o.spend ? money(o.spend.usd) : '—'}
          hint=${o.spend ? `${tok(o.spend.tokens)} token · ${o.spend.runs} 轮` : '没有窗口记录'}
        />
        <${Card} label="工作区占用" value=${bytes(o.bytes)} hint=${o.workspace.workspaceDir} />
      </${Cards}>
      <${TrendPanel} trend=${trend} />
      <div class="grid-2">
        <${LastRunPanel} last=${o.lastRun} reportCount=${o.counts.reports} />
        <${LastCyclePanel} cycle=${o.lastCycle} />
      </div>
      <${StatePanel} o=${o} />
    `}
  />`;
}
