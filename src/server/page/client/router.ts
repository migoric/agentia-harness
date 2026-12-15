/**
 * 路由解析与导航：hash 路由（`#/runs?q=...`），不引入 router 库。
 *
 * 与旧版同一套地址：页面、报告、轮次都能直接贴链接。
 */
import { useEffect, useState } from 'preact/hooks';

export type RouteName =
  | 'overview'
  | 'loop'
  | 'benchmark'
  | 'datasets'
  | 'runs'
  | 'compare'
  | 'cycles'
  | 'ledger'
  | 'ops'
  | 'system';
const ROUTES: readonly RouteName[] = [
  'overview',
  'loop',
  'benchmark',
  'datasets',
  'runs',
  'compare',
  'cycles',
  'ledger',
  'ops',
  'system',
];

/** 证据链四页：按「通过率 → 翻面 → 轮次 → 原账本」排；主侧栏合并成一项「证据」 */
export const EVIDENCE_TABS: readonly {
  readonly href: string;
  readonly label: string;
  readonly route: RouteName;
}[] = [
  { href: '#/runs', label: '评测报告', route: 'runs' },
  { href: '#/compare', label: '两份对比', route: 'compare' },
  { href: '#/cycles', label: 'RSI 轮次', route: 'cycles' },
  { href: '#/ledger', label: '决策账本', route: 'ledger' },
];
export const EVIDENCE_ROUTES: readonly RouteName[] = EVIDENCE_TABS.map((t) => t.route);

export interface RouteState {
  readonly name: RouteName;
  readonly parts: readonly string[];
  readonly q: Readonly<Record<string, string>>;
  readonly raw: string;
}

export const TITLES: Readonly<Record<RouteName, readonly [string, string]>> = {
  overview: ['总览', '这一版资产跑得怎么样'],
  loop: ['在线闭环', '标注 → 基线评测 → RSI → 审批 → 采纳后验证，一条在线流水线'],
  benchmark: ['基准跑分', '同一套冻结用例上，多个模型 / agent 同台跑分'],
  datasets: ['数据集', '行式样本资产：按行采集输出 → 人工标注 → 失败行回流成用例'],
  runs: ['评测', '每一次 eval 的报告，点进去看逐条用例'],
  compare: ['对比', '两次评测之间，哪些用例翻了面'],
  cycles: ['RSI 轮次', '每一轮提了什么、验证结果、有没有被门拦下'],
  ledger: ['决策账本', '每一次采纳/拒绝的原始记录与行级差异'],
  ops: ['操作台', '标注、任务、审批、用例与资产：鉴权 + 审计 + 工作区锁'],
  system: ['系统', '工作区、资产、读数后端与预算窗口'],
};

export function parseHash(hash: string): RouteState {
  let raw = (hash || '#/overview').replace(/^#/, '');
  const qi = raw.indexOf('?');
  let qs = '';
  if (qi >= 0) {
    qs = raw.slice(qi + 1);
    raw = raw.slice(0, qi);
  }
  const parts = raw
    .split('/')
    .filter((s) => s !== '')
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });
  const q: Record<string, string> = {};
  for (const pair of qs.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const k = eq < 0 ? pair : pair.slice(0, eq);
    const v = eq < 0 ? '' : pair.slice(eq + 1);
    try {
      q[decodeURIComponent(k)] = decodeURIComponent(v);
    } catch {
      q[k] = v;
    }
  }
  const head = parts[0] as RouteName | undefined;
  const name: RouteName = head && ROUTES.includes(head) ? head : 'overview';
  return { name, parts, q, raw: hash || '#/overview' };
}

export function useHashRoute(): RouteState {
  const [route, setRoute] = useState<RouteState>(() => parseHash(location.hash));
  useEffect(() => {
    const onChange = (): void => {
      setRoute(parseHash(location.hash));
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}

export function navigate(href: string): void {
  const target = href.startsWith('#') ? href : `#${href}`;
  if (location.hash === target) {
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  } else {
    location.hash = target;
  }
}
