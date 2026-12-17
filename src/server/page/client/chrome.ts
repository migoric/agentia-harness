/** 应用外壳部件：侧栏、顶栏、命令面板、toast */
import { useEffect, useRef, useState } from 'preact/hooks';
import { api, onToast } from './api.js';
import { useResource } from './context.js';
import { ago } from './format.js';
import { html } from './html.js';
import { Icon } from './icons.js';
import {
  EVIDENCE_ROUTES,
  EVIDENCE_TABS,
  navigate,
  type RouteName,
  type RouteState,
  TITLES,
} from './router.js';
import type { CycleSummary, Overview, ReportListResponse } from './types.js';

const NAV: readonly {
  readonly href: string;
  readonly route: RouteName | 'evidence';
  readonly label: string;
  readonly icon: string;
}[] = [
  { href: '#/overview', route: 'overview', label: '总览', icon: 'overview' },
  { href: '#/loop', route: 'loop', label: '在线闭环', icon: 'loop' },
  { href: '#/benchmark', route: 'benchmark', label: '基准跑分', icon: 'bench' },
  { href: '#/datasets', route: 'datasets', label: '数据集', icon: 'dataset' },
  { href: '#/runs', route: 'evidence', label: '证据', icon: 'runs' },
  { href: '#/ops', route: 'ops', label: '操作台', icon: 'ops' },
  { href: '#/system', route: 'system', label: '系统信息', icon: 'system' },
];

function navActive(route: RouteState, item: (typeof NAV)[number]): boolean {
  if (item.route === route.name) return true;
  return item.route === 'evidence' && EVIDENCE_ROUTES.includes(route.name);
}

export function bootAt(): string {
  return document.querySelector('meta[name="harness-boot"]')?.getAttribute('content') ?? '—';
}

export function Sidebar({ route, updatedAt }: { route: RouteState; updatedAt: number }) {
  const res = useResource(() => api<Overview>('/api/overview'), []);
  const o = res.data;
  const backend = o
    ? o.workspace.backend === 'postgres'
      ? `Postgres · schema ${o.workspace.schemaVersion ?? '?'}`
      : '文件后端 · .workspace'
    : 'backend …';
  return html`<aside class="side">
    <div class="brand">
      <div class="logo"><span></span><span></span><span></span></div>
      <div class="brand-text"><b>harness</b><span>console</span></div>
    </div>
    <div class="ws">
      <div class="k">工作区</div>
      <div class="v" title=${o?.workspace.key ?? ''}>${o?.workspace.key ?? '…'}</div>
    </div>
    <nav class="nav" aria-label="主导航">
      ${NAV.map(
        (n) => html`<a
          href=${n.href}
          data-route=${n.route}
          aria-current=${navActive(route, n) ? 'page' : undefined}
        ><${Icon} name=${n.icon} size=${16} /><span>${n.label}</span></a>`,
      )}
    </nav>
    <div class="spacer"></div>
    <div class="foot">
      <div class="badge"><span class="dot"></span><span>更新于 ${ago(updatedAt)}</span></div>
      <div
        class="badge"
        title="看板只读；写工作区（标注 / 用例 / 资产 / 审批 / 任务）走操作台（鉴权 + 审计 + 工作区锁），RSI 写权限仍只在 CLI 与 rsi --watch"
      >
        只读看板 · 写操作走操作台
      </div>
      <div class="badge dim" title="数据存储后端">${backend}</div>
      <div class="badge dim" title="服务进程启动时刻（UTC）。看不到这一枚 = 你拿到的是旧页面">
        <span id="boot">启动 ${bootAt()}</span>
      </div>
    </div>
  </aside>`;
}

export function Header({
  route,
  query,
  onQuery,
  searchRef,
  onRefresh,
  theme,
  onToggleTheme,
}: {
  route: RouteState;
  query: string;
  onQuery: (v: string) => void;
  searchRef: { current: HTMLInputElement | null };
  onRefresh: () => void;
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
}) {
  const title = TITLES[route.name] ?? ['控制台', ''];
  const submit = (): void => {
    const v = query.trim();
    if (route.name === 'runs' || route.name === 'overview') {
      navigate(`#/runs${v ? `?q=${encodeURIComponent(v)}` : ''}`);
    } else if (v) {
      navigate(`#/runs?q=${encodeURIComponent(v)}`);
    }
  };
  return html`<header class="top">
    <div class="top-title">
      <h1>${title[0]}</h1>
      <div class="sub">${title[1]}</div>
    </div>
    <div class="grow"></div>
    <label class="search">
      <${Icon} name="search" size=${15} />
      <input
        ref=${searchRef}
        type="search"
        placeholder="搜索报告 / 用例 / 提案"
        aria-label="搜索"
        value=${query}
        onInput=${(e: Event) => onQuery((e.target as HTMLInputElement).value)}
        onKeyDown=${(e: KeyboardEvent) => {
          if (e.key === 'Enter') submit();
          if (e.key === 'Escape') onQuery('');
        }}
      />
      <kbd>/</kbd>
    </label>
    <button class="icon-btn" title="重新取数" aria-label="刷新" onClick=${onRefresh}>
      <${Icon} name="refresh" size=${16} />
    </button>
    <button
      class="icon-btn"
      title=${theme === 'dark' ? '切换亮色' : '切换暗色'}
      aria-label="切换亮/暗"
      onClick=${onToggleTheme}
    >
      <${Icon} name=${theme === 'dark' ? 'sun' : 'moon'} size=${16} />
    </button>
  </header>`;
}

interface PaletteItem {
  readonly label: string;
  readonly hint: string;
  readonly href: string;
}

function basePalette(): PaletteItem[] {
  const out: PaletteItem[] = [];
  for (const n of NAV) {
    if (n.route === 'evidence') {
      for (const t of EVIDENCE_TABS) {
        out.push({ label: `证据 · ${t.label}`, hint: t.href.replace('#/', ''), href: t.href });
      }
    } else {
      out.push({ label: n.label, hint: n.href.replace('#/', ''), href: n.href });
    }
  }
  return out;
}

export function Palette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const [remote, setRemote] = useState<PaletteItem[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setCursor(0);
    setRemote([]);
    const timer = setTimeout(() => inputRef.current?.focus(), 0);
    let alive = true;
    Promise.all([
      api<ReportListResponse>('/api/reports?limit=12').catch(() => null),
      api<{ cycles: CycleSummary[] }>('/api/rsi/cycles?limit=8').catch(() => null),
    ]).then(([reports, cycles]) => {
      if (!alive) return;
      const out: PaletteItem[] = [];
      for (const r of reports?.reports ?? []) {
        out.push({
          label: r.name,
          hint: `${(r.passRate * 100).toFixed(1)}% · ${r.passed}/${r.total}`,
          href: `#/runs/${encodeURIComponent(r.name)}`,
        });
      }
      for (const c of cycles?.cycles ?? []) {
        out.push({
          label: c.cycleId,
          hint: `采纳 ${c.accepted}/${c.verified}`,
          href: `#/cycles/${encodeURIComponent(c.cycleId)}`,
        });
      }
      setRemote(out);
    });
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [open]);

  const q = query.trim().toLowerCase();
  const items = [...basePalette(), ...remote]
    .filter((it) => q === '' || `${it.label} ${it.hint}`.toLowerCase().includes(q))
    .slice(0, 40);

  const go = (it: PaletteItem | undefined): void => {
    if (!it) return;
    onClose();
    navigate(it.href);
  };

  if (!open) return null;
  return html`<div
    class="palette"
    role="dialog"
    aria-label="跳转"
    onMouseDown=${(e: MouseEvent) => {
      if (e.target === e.currentTarget) onClose();
    }}
  >
    <div class="palette-box">
      <div class="palette-input">
        <${Icon} name="search" size=${16} />
        <input
          ref=${inputRef}
          type="text"
          placeholder="跳到…（页面、报告、轮次）"
          aria-label="跳转"
          value=${query}
          onInput=${(e: Event) => {
            setQuery((e.target as HTMLInputElement).value);
            setCursor(0);
          }}
          onKeyDown=${(e: KeyboardEvent) => {
            if (e.key === 'ArrowDown') {
              setCursor((c) => Math.min(c + 1, Math.max(0, items.length - 1)));
              e.preventDefault();
            } else if (e.key === 'ArrowUp') {
              setCursor((c) => Math.max(c - 1, 0));
              e.preventDefault();
            } else if (e.key === 'Enter') {
              go(items[cursor]);
            } else if (e.key === 'Escape') {
              onClose();
            }
          }}
        />
      </div>
      <ul role="listbox">
        ${items.map(
          (it, i) => html`<li
            role="option"
            aria-selected=${i === cursor ? 'true' : 'false'}
            onMouseEnter=${() => setCursor(i)}
            onClick=${() => go(it)}
          >
            <span>${it.label}</span><small>${it.hint}</small>
          </li>`,
        )}
        ${items.length === 0 ? html`<li class="palette-empty">没有匹配项</li>` : null}
      </ul>
    </div>
  </div>`;
}

export function Toast() {
  const [state, setState] = useState<{ msg: string; on: boolean }>({ msg: '', on: false });
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = onToast((msg) => {
      setState({ msg, on: true });
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => setState((s) => ({ ...s, on: false })), 1800);
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
    };
  }, []);
  return html`<div class=${state.on ? 'toast on' : 'toast'} role="status">${state.msg}</div>`;
}
