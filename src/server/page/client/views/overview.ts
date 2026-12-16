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
import { Bar, Card, Cards, Empty, Kv, Panel, Pill, Readout } from '../ui.js';
import { type LoopResponse, STATUS_LABEL, STOP_LABEL } from './loop-parts.js';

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
      action=${{ label: '去发起评测', href: '#/ops/jobs' }}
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
        action=${{ label: '去发起评测', href: '#/ops/jobs' }}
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
        action=${{ label: '去在线闭环', href: '#/loop' }}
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

interface NextStep {
  readonly kind: 'ok' | 'bad' | 'warn' | 'accent' | '';
  readonly label: string;
  readonly text: string;
  readonly link?: string;
  readonly cta?: string;
}

function buildSteps(o: Overview, loop: LoopResponse | null): NextStep[] {
  const steps: NextStep[] = [];
  const r = loop?.readiness;
  if (r !== undefined) {
    const cal = r.calibration;
    if (cal === null) {
      steps.push({
        kind: 'bad',
        label: '阻塞',
        text: r.calibrationError ?? '判官校准读数读不出来',
        link: '#/ops/label',
        cta: '去标注页',
      });
    } else if (!cal.ready) {
      const why = !cal.enoughEntries
        ? `判官校准样本 ${cal.entries}/${cal.minEntries} 条，还差 ${cal.minEntries - cal.entries} 条`
        : cal.latest === null
          ? '还没有带 judgeCalibration 的评测报告'
          : `判官一致率 ${pct(cal.latest.agreement)} 低于门槛 ${pct(cal.minAgreement)}`;
      steps.push({ kind: 'warn', label: '待校准', text: why, link: '#/ops/label', cta: '去标注' });
    } else {
      steps.push({
        kind: 'ok',
        label: '就绪',
        text: `判官校准已就绪（一致率 ${pct(cal.latest?.agreement ?? 0)}）`,
      });
    }
    if (r.pendingApprovals > 0) {
      const waiting = loop?.runs.find((x) => x.status === 'awaiting_approval');
      steps.push({
        kind: 'warn',
        label: '待审批',
        text: `${r.pendingApprovals} 条待批提案${
          waiting !== undefined ? `（闭环 ${waiting.id} 正停在这里）` : ''
        }`,
        link:
          waiting !== undefined ? `#/loop/${encodeURIComponent(waiting.id)}` : '#/ops/approvals',
        cta: waiting !== undefined ? '就地审批' : '去审批',
      });
    }
  }
  const run = loop?.run ?? null;
  if (loop?.active === true && run !== null) {
    steps.push({
      kind: 'accent',
      label: '进行中',
      text: `在线闭环运行中：第 ${run.rounds} 轮 · ${STATUS_LABEL[run.status] ?? run.status}`,
      link: `#/loop/${encodeURIComponent(run.id)}`,
      cta: '看时间线',
    });
  } else if (run !== null) {
    steps.push({
      kind: '',
      label: '上一条',
      text: `最近闭环 ${run.id}：${STATUS_LABEL[run.status] ?? run.status}${
        run.stopReason !== undefined ? ` · ${STOP_LABEL[run.stopReason] ?? run.stopReason}` : ''
      }`,
      link: `#/loop/${encodeURIComponent(run.id)}`,
      cta: '看时间线',
    });
  } else {
    steps.push({
      kind: 'accent',
      label: '起步',
      text: '还没有跑过在线闭环：一条线跑完 基线 → RSI → 审批 → 验证',
      link: '#/loop',
      cta: '启动在线闭环',
    });
  }
  const audit = o.caseAudit;
  if (audit !== undefined && audit !== null && audit.total > 0 && audit.hardRate < 0.6) {
    steps.push({
      kind: audit.hardRate === 0 ? 'bad' : 'warn',
      label: '判据偏弱',
      text: `硬判据 ${audit.hard}/${audit.total}（${pct(audit.hardRate)}），低于 60%：软判据的假绿会把通过率抬高`,
      link: '#/ops/cases',
      cta: '看用例',
    });
  }
  if (o.lastRun !== null) {
    const failed = o.lastRun.total - o.lastRun.passed;
    steps.push({
      kind: failed > 0 ? 'warn' : 'ok',
      label: failed > 0 ? '有失败' : '全过',
      text:
        failed > 0
          ? `最近评测 ${pct(o.lastRun.passRate)}：${failed} 条用例没过`
          : `最近评测全过（${o.lastRun.passed}/${o.lastRun.total}）`,
      link: `#/runs/${encodeURIComponent(o.lastRun.name)}`,
      cta: failed > 0 ? '看失败用例' : '看报告',
    });
  } else {
    steps.push({
      kind: '',
      label: '缺报告',
      text: '还没有评测报告',
      link: '#/loop',
      cta: '跑一次基线',
    });
  }
  steps.push({
    kind: '',
    label: '比一比',
    text: '同一套冻结用例上，多个模型 / agent 同台跑分（benchmark）',
    link: '#/benchmark',
    cta: '看跑分榜',
  });
  steps.push({
    kind: '',
    label: '样本集',
    text: '行式样本资产（dataset）：按行采集输出 → 人工标注 pass/fail → 失败行回流成用例',
    link: '#/datasets',
    cta: '看数据集',
  });
  return steps;
}

function NextStepsPanel({ o, loop }: { o: Overview; loop: LoopResponse | null }) {
  const steps = buildSteps(o, loop);
  return html`<${Panel}
    title="下一步"
    hint="把标注 → 基线评测 → RSI → 审批 → 验证串成一条线：这里只列此刻能点的动作"
  >
    <div class="stack">
      ${steps.map(
        (s) => html`<div class="chips">
          <${Pill} text=${s.label} kind=${s.kind} />
          <span class="ops-cell">${s.text}</span>
          ${s.link !== undefined ? html`<a class="chip" href=${s.link}>${s.cta ?? '打开'} →</a>` : null}
        </div>`,
      )}
    </div>
  </${Panel}>`;
}

export function OverviewView() {
  const res = useResource(async () => {
    const [o, trend, loop] = await Promise.all([
      api<Overview>('/api/overview'),
      api<{ points: TrendPoint[] }>('/api/trend?limit=30'),
      api<LoopResponse>('/api/loop').catch(() => null),
    ]);
    return { o, trend: trend.points ?? [], loop };
  }, []);
  return html`<${Loadable}
    res=${res}
    render=${({
      o,
      trend,
      loop,
    }: {
      o: Overview;
      trend: TrendPoint[];
      loop: LoopResponse | null;
    }) => html`
      <${NextStepsPanel} o=${o} loop=${loop} />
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
