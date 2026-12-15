/** 应用根组件：路由分发、主题、自动刷新与全局快捷键 */
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { Header, Palette, Sidebar, Toast } from './chrome.js';
import { AppContext, type Theme } from './context.js';
import { html } from './html.js';
import { type RouteState, useHashRoute } from './router.js';
import { BenchView } from './views/bench.js';
import { BenchDetailView } from './views/bench-detail.js';
import { CompareView } from './views/compare.js';
import { CyclesView, CycleView } from './views/cycles.js';
import { DatasetDetailView } from './views/dataset-detail.js';
import { DatasetRunView } from './views/dataset-run.js';
import { DatasetsView } from './views/datasets.js';
import { LedgerView } from './views/ledger.js';
import { LoopView } from './views/loop.js';
import { LoopDetailView } from './views/loop-detail.js';
import { OpsView } from './views/ops.js';
import { OverviewView } from './views/overview.js';
import { RunView } from './views/run.js';
import { RunsView } from './views/runs.js';
import { SystemView } from './views/system.js';

export function initialTheme(): Theme {
  try {
    return localStorage.getItem('harness-theme') === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

export function applyTheme(theme: Theme): void {
  document.body.classList.toggle('light', theme === 'light');
}

function RouteView({ route }: { route: RouteState }) {
  const detail = route.parts[1];
  switch (route.name) {
    case 'runs':
      return detail ? html`<${RunView} name=${detail} />` : html`<${RunsView} q=${route.q} />`;
    case 'compare':
      return html`<${CompareView} q=${route.q} />`;
    case 'cycles':
      return detail ? html`<${CycleView} id=${detail} />` : html`<${CyclesView} />`;
    case 'ledger':
      return html`<${LedgerView} q=${route.q} />`;
    case 'ops':
      return html`<${OpsView} tab=${detail} />`;
    case 'loop':
      return detail ? html`<${LoopDetailView} id=${detail} />` : html`<${LoopView} />`;
    case 'benchmark':
      return detail ? html`<${BenchDetailView} id=${detail} />` : html`<${BenchView} />`;
    case 'datasets': {
      const runId = route.parts[3];
      if (detail !== undefined && route.parts[2] === 'runs' && runId !== undefined) {
        return html`<${DatasetRunView} name=${detail} runId=${runId} />`;
      }
      return detail !== undefined
        ? html`<${DatasetDetailView} name=${detail} />`
        : html`<${DatasetsView} />`;
    }
    case 'system':
      return html`<${SystemView} />`;
    default:
      return html`<${OverviewView} />`;
  }
}

export function App() {
  const route = useHashRoute();
  const [tick, setTick] = useState(0);
  const [at, setAt] = useState(() => Date.now());
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [query, setQuery] = useState(route.q.q ?? '');
  const searchRef = useRef<HTMLInputElement>(null);

  // 路由变化：同步搜索框、重置更新时间
  useEffect(() => {
    setQuery(route.q.q ?? '');
    setAt(Date.now());
  }, [route.raw]);

  const refresh = useCallback(() => {
    setTick((t) => t + 1);
    setAt(Date.now());
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next: Theme = prev === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      try {
        localStorage.setItem('harness-theme', next);
      } catch {
        /* 存不了就只影响本标签页 */
      }
      return next;
    });
  }, []);

  // 20 秒自动刷新：只在列表/概览上跑，详情页不打断阅读，后台标签页跳过
  useEffect(() => {
    const listRoute =
      route.name === 'overview' ||
      route.name === 'runs' ||
      route.name === 'cycles' ||
      route.name === 'ledger';
    if (!listRoute || route.parts[1]) return;
    const timer = setInterval(() => {
      if (document.hidden) return;
      setTick((t) => t + 1);
      setAt(Date.now());
    }, 20_000);
    return () => clearInterval(timer);
  }, [route.name, route.parts]);

  // 全局快捷键：⌘K / Ctrl+K 打开跳转，Esc 关闭，/ 聚焦搜索
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null;
      const typing =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        target?.tagName === 'SELECT';
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      } else if (e.key === 'Escape' && paletteOpen) {
        setPaletteOpen(false);
      } else if (e.key === '/' && !typing && !paletteOpen) {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [paletteOpen]);

  return html`<${AppContext.Provider} value=${{ tick, theme, refresh, toggleTheme }}>
    <div class="app">
      <${Sidebar} route=${route} updatedAt=${at} />
      <div class="main">
        <${Header}
          route=${route}
          query=${query}
          onQuery=${setQuery}
          searchRef=${searchRef}
          onRefresh=${refresh}
          theme=${theme}
          onToggleTheme=${toggleTheme}
        />
        <main class="wrap" id="view">
          <${RouteView} route=${route} />
        </main>
      </div>
    </div>
    <${Palette} open=${paletteOpen} onClose=${() => setPaletteOpen(false)} />
    <${Toast} />
  </${AppContext.Provider}>`;
}
