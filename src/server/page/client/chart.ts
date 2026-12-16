/**
 * 通过率走势图：Preact 组件包住 ECharts 的 init / setOption / dispose。
 *
 * 生命周期由组件自己负责（挂载时 init、卸载时 dispose、主题或数据变化时重画），
 * 不再需要视图渲染完后全局扫一遍 DOM。颜色仍从 CSS 变量读出来固化进 option ——
 * canvas 不认 `var()`。
 */

import { useEffect, useRef } from 'preact/hooks';
import { pct, when } from './format.js';
import { html } from './html.js';

export interface SparkPoint {
  readonly at: string | null;
  readonly value: number;
}

interface EChartsInstance {
  setOption(option: unknown): void;
  resize(): void;
  dispose(): void;
}

interface EChartsStatic {
  init(el: HTMLElement, theme?: string | null, opts?: { renderer?: string }): EChartsInstance;
}

declare global {
  interface Window {
    echarts?: EChartsStatic;
  }
}

function cssVar(cs: CSSStyleDeclaration, name: string, fallback: string): string {
  const v = cs.getPropertyValue(name).trim();
  return v || fallback;
}

function chartOption(points: readonly SparkPoint[]): unknown {
  const cs = getComputedStyle(document.body);
  // 走势线用独立的 --chart（纸墨色系里的钢蓝），不跟强调色/状态色抢语义
  const accent = cssVar(cs, '--chart', '#8aa9c4');
  const line = cssVar(cs, '--line', '#2a2b26');
  const line2 = cssVar(cs, '--line2', '#3d3e37');
  const muted = cssVar(cs, '--muted', '#9a978c');
  const dim = cssVar(cs, '--dim', '#6f6d64');
  const panel = cssVar(cs, '--surface-2', '#1c1d1a');
  const text = cssVar(cs, '--text', '#efede6');
  const mono = cssVar(cs, '--mono', 'monospace');
  const last = points.length - 1;
  const first = points[0];
  const latest = points[last];

  return {
    animation: false,
    grid: { left: 46, right: 56, top: 16, bottom: 24 },
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: panel,
      borderColor: line2,
      borderWidth: 1,
      padding: [6, 10],
      textStyle: { color: text, fontSize: 12 },
      axisPointer: { type: 'line', lineStyle: { color: line2, width: 1 } },
      formatter: (ps: unknown): string => {
        const firstPoint = (ps as { dataIndex?: number }[])[0];
        const p = points[firstPoint?.dataIndex ?? -1];
        if (!p) return '';
        return `${p.at ? `${when(p.at)}　` : ''}${pct(p.value)}`;
      },
    },
    xAxis: {
      type: 'category',
      boundaryGap: false,
      data: points.map((_, i) => String(i)),
      axisLine: { lineStyle: { color: line } },
      axisTick: { show: false },
      axisLabel: {
        color: dim,
        fontSize: 10.5,
        fontFamily: mono,
        margin: 8,
        formatter: (_val: string, i: number): string => {
          if (i === 0) return first?.at ? when(first.at) : '';
          if (i === last) return latest?.at ? when(latest.at) : '';
          return '';
        },
      },
    },
    yAxis: {
      type: 'value',
      min: 0,
      max: 1,
      splitNumber: 2,
      axisLabel: {
        color: muted,
        fontSize: 10.5,
        fontFamily: mono,
        formatter: (val: number): string => `${Math.round(val * 100)}%`,
      },
      splitLine: { lineStyle: { color: line } },
      axisLine: { show: false },
      axisTick: { show: false },
    },
    series: [
      {
        type: 'line',
        data: points.map((p) => p.value),
        showSymbol: points.length === 1,
        symbolSize: 5,
        itemStyle: { color: accent },
        lineStyle: { width: 2, color: accent },
        areaStyle: { color: accent, opacity: 0.08 },
        endLabel: {
          show: true,
          color: accent,
          fontSize: 11,
          fontFamily: mono,
          offset: [6, 0],
          formatter: (p: { value: number }): string => pct(p.value),
        },
        emphasis: { focus: 'none' },
      },
    ],
  };
}

export function Spark({ points, theme }: { points: readonly SparkPoint[]; theme: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const echarts = window.echarts;
    if (echarts === undefined) {
      node.className = 'spark missing';
      node.textContent = '图表库未加载（/assets/echarts.js）';
      return;
    }
    let inst: EChartsInstance | null = null;
    try {
      inst = echarts.init(node, null, { renderer: 'canvas' });
      inst.setOption(chartOption(points));
    } catch {
      node.className = 'spark missing';
      node.textContent = '图表初始化失败';
      return;
    }
    const onResize = (): void => inst?.resize();
    window.addEventListener('resize', onResize);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(onResize);
      ro.observe(node);
    }
    return () => {
      window.removeEventListener('resize', onResize);
      ro?.disconnect();
      inst?.dispose();
      inst = null;
    };
  }, [points, theme]);

  return html`<div class="spark-wrap"><div class="spark" ref=${ref}></div></div>`;
}
