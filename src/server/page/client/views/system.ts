/** 系统：工作区、资产、读数后端、自描述与常用命令 */
import { api, copyText } from '../api.js';
import { Loadable } from '../common.js';
import { useResource } from '../context.js';
import { bytes, money, tok, when } from '../format.js';
import { Fragment, html } from '../html.js';
import { Icon } from '../icons.js';
import type { HealthResponse, Overview } from '../types.js';
import { Card, Cards, Kv, Panel } from '../ui.js';

const COMMANDS = [
  'harness eval --save',
  'harness rsi --rounds 3 --repeat 3',
  'harness db sync',
  'harness db status',
  'harness report a.json b.json',
];

function WorkspacePanel({ o }: { o: Overview }) {
  const pairs = [
    ['工作区标识', o.workspace.key],
    ['appName', o.workspace.appName],
    ['资产指纹（进程）', o.assets.running],
    ['资产指纹（磁盘）', o.assets.onDisk === null ? '读不动' : o.assets.onDisk],
    ['资产漂移', o.assets.drift === null ? '未知' : o.assets.drift ? '有（该重启 serve）' : '一致'],
    ['用例 / 报告', `${o.counts.evals} / ${o.counts.reports}`],
    ['轮次 / 账本', `${o.counts.cycles} / ${o.counts.journalEntries}`],
    ['生效采纳', o.counts.liveAccepted],
    [
      '预算窗口',
      o.spend ? `${money(o.spend.usd)} · ${tok(o.spend.tokens)} token · ${o.spend.runs} 轮` : '无',
    ],
    ['窗口起点', o.spend ? when(o.spend.startedAt) : '—'],
    ['启动时长', `${Math.round((o.queue?.uptimeMs ?? 0) / 60000)} 分钟`],
  ];
  return html`<${Panel} title="工作区" hint=${o.workspace.root}>
    <${Kv} pairs=${pairs} />
  </${Panel}>`;
}

export function SystemView() {
  const res = useResource(async () => {
    const [o, h] = await Promise.all([
      api<Overview>('/api/overview'),
      api<HealthResponse>('/health'),
    ]);
    return { o, h };
  }, []);

  return html`<${Loadable}
    res=${res}
    render=${({ o, h }: { o: Overview; h: HealthResponse }) => html`<${Fragment}>
      <${Cards}>
        <${Card}
          label="读数后端"
          value=${o.workspace.backend === 'postgres' ? 'Postgres' : '文件'}
          hint=${
            o.workspace.backend === 'postgres'
              ? `schema ${o.workspace.schemaVersion ?? '?'}`
              : '.workspace/*.json'
          }
          tone="ok"
        />
        <${Card}
          label="鉴权"
          value=${h.auth === 'key' ? 'Bearer' : '回环'}
          hint=${h.auth === 'key' ? '对外监听需要 key' : '只接受本机请求'}
        />
        <${Card}
          label="队列"
          value=${`${o.queue?.queued ?? 0}/${o.queue?.maxQueue ?? '?'}`}
          hint="排队 + 在飞"
        />
        <${Card} label="占用" value=${bytes(o.bytes)} hint=${o.workspace.workspaceDir} />
      </${Cards}>

      <${WorkspacePanel} o=${o} />

      <${Panel} title="这台服务的自描述" hint="openapi 与路由表同源（判据 20）">
        <div class="chips">
          <a class="chip" href="/openapi.json" target="_blank" rel="noreferrer">
            GET /openapi.json <${Icon} name="external" size=${12} />
          </a>
          <a class="chip" href="/health" target="_blank" rel="noreferrer">
            GET /health <${Icon} name="external" size=${12} />
          </a>
        </div>
        <pre class="raw">${JSON.stringify(h, null, 2)}</pre>
      </${Panel}>

      <${Panel} title="常用命令" hint="点一下复制">
        <div class="chips">
          ${COMMANDS.map(
            (c) => html`<button class="chip mono-chip" onClick=${() => copyText(c)}>${c}</button>`,
          )}
        </div>
      </${Panel}>
    </${Fragment}>`}
  />`;
}
