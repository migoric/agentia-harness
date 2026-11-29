/**
 * 走势图的客户端部分（ECharts 自托管子集，见 `asset-echarts.ts`）。
 *
 * 为什么换成 ECharts 而不是继续手写 SVG：手写那条路要自己维护坐标换算、刻度选取、
 * 悬停命中、末端标签、宽度伸缩下的字形变形 —— 这些 ECharts 全都处理好了，而每加一张
 * 图（成本、token、轮次）都要再写一遍。代价是下面这四个**集成**上的边界，一次写对
 * 之后就一直对：
 *
 * 1. **init 必须在节点进文档之后**。`echarts.init` 读容器的 clientWidth，对一个还没
 *    挂上的节点 init 会得到 0 宽（表现为空白图）。所以渲染不由 `spark()` 自己做，而是
 *    视图插入 DOM 后由 `mountCharts(view)` 统一扫一遍。
 * 2. **每次视图重建都要 dispose**。看板每 20 秒自动刷新、切路由会整块重建 view，
 *    不 dispose 就是每 20 秒多一个 canvas 和一个 resize 订阅。
 * 3. **主题切换要重建**。canvas 拿不到 CSS 变量，颜色得在 init 时用 `getComputedStyle`
 *    读出来固化进 option。所以切亮/暗之后必须重画 —— 否则文字在浅色底上看不见。
 * 4. **宽度变化要 resize**。ECharts 不像 SVG 那样随容器伸缩，它按像素画。
 *
 * 与其它 page-*.ts 一样活在外层模板字面量里：**不许出现反引号与美元花括号**。
 */

export const BOARD_CHART = `
  /* ── 走势图 ────────────────────────────────────────────────── */
  var charts = [];

  /* 颜色直接读 CSS 变量，不在 JS 里再抄一份十六进制 —— 抄一份就多一处会和
     page-style.ts 漂移的真相。canvas 不认 var()，但 JS 读得到解析后的值。 */
  function cssVar(cs, name, fallback) {
    var v = cs.getPropertyValue(name);
    v = v ? v.trim() : '';
    return v || fallback;
  }

  function chartOption(points) {
    var cs = getComputedStyle(document.body);
    var accent = cssVar(cs, '--accent', '#8fa9c9');
    var line = cssVar(cs, '--line', '#26282e');
    var line2 = cssVar(cs, '--line2', '#3a3d45');
    var muted = cssVar(cs, '--muted', '#9a9da5');
    var dim = cssVar(cs, '--dim', '#70747c');
    var panel = cssVar(cs, '--panel', '#15161a');
    var text = cssVar(cs, '--text', '#e6e7ea');
    var mono = cssVar(cs, '--mono', 'monospace');
    var last = points.length - 1;

    return {
      animation: false,
      /* 右边留 52px 给末端那个百分比标签，否则它会被裁掉；
         上边 12px 让 100% 的线不至于贴着卡片边缘。 */
      grid: { left: 42, right: 52, top: 12, bottom: 20 },
      tooltip: {
        trigger: 'axis',
        confine: true,
        backgroundColor: panel,
        borderColor: line2,
        borderWidth: 1,
        padding: [5, 8],
        textStyle: { color: text, fontSize: 11.5 },
        axisPointer: { type: 'line', lineStyle: { color: line2, width: 1 } },
        formatter: function (ps) {
          var p = points[ps[0].dataIndex];
          if (!p) return '';
          /* 时间在前、数值在后：鼠标找的是"哪一次"，数值是顺带确认 */
          return (p.at ? when(p.at) + '　' : '') + pct(p.value);
        }
      },
      xAxis: {
        type: 'category',
        boundaryGap: false,
        data: points.map(function (_, i) { return String(i); }),
        axisLine: { lineStyle: { color: line } },
        axisTick: { show: false },
        /* 只标首尾：三十个刻度标全会糊成一条灰带，而这一屏要回答的只是"跨度多长" */
        axisLabel: {
          color: dim, fontSize: 10.5, fontFamily: mono, margin: 7,
          formatter: function (val, i) {
            if (i === 0) return points[0].at ? when(points[0].at) : '';
            if (i === last) return points[last].at ? when(points[last].at) : '';
            return '';
          }
        }
      },
      yAxis: {
        type: 'value',
        /* 固定 0–100 而不是自适应：通过率的自然区间是 0 到 1，
           自适应会把 88% 和 92% 画成天壤之别，读的人会以为崩了。 */
        min: 0, max: 1, splitNumber: 2,
        axisLabel: {
          color: muted, fontSize: 10.5, fontFamily: mono,
          formatter: function (val) { return Math.round(val * 100) + '%'; }
        },
        splitLine: { lineStyle: { color: line } },
        axisLine: { show: false },
        axisTick: { show: false }
      },
      series: [{
        type: 'line',
        data: points.map(function (p) { return p.value; }),
        /* 只有一个点时 line 画不出线段 —— 那一根点必须显出来，否则整块空白 */
        showSymbol: points.length === 1,
        symbolSize: 5,
        itemStyle: { color: accent },
        lineStyle: { width: 1.5, color: accent },
        /* 末端直接标数值。这是这张图唯一"必须一眼看到"的数字，
           此前它藏在一行 readout 里，得左右对照才认出线尾落在哪。 */
        endLabel: {
          show: true,
          color: accent,
          fontSize: 11,
          fontFamily: mono,
          offset: [5, 0],
          formatter: function (p) { return pct(p.value); }
        },
        emphasis: { focus: 'none' }
      }]
    };
  }

  /* 把已经不在文档里的实例清掉，再给新节点 init。
     不扫这一遍的话，20 秒一次的自动刷新会稳定泄漏 canvas。 */
  function mountCharts(root) {
    for (var i = charts.length - 1; i >= 0; i--) {
      var old = charts[i];
      if (document.contains(old.el)) continue;
      old.inst.dispose();
      charts.splice(i, 1);
    }
    var nodes = root.querySelectorAll('.spark[data-chart]');
    Array.prototype.forEach.call(nodes, function (n) {
      if (n.__inst) return;
      var points = n.__points || [];
      if (points.length === 0) return;
      if (typeof window.echarts === 'undefined') {
        n.className = 'spark missing';
        n.textContent = '图表库未加载（/assets/echarts.js）';
        return;
      }
      var inst = window.echarts.init(n, null, { renderer: 'canvas' });
      inst.setOption(chartOption(points));
      n.__inst = inst;
      charts.push({ el: n, inst: inst });
    });
  }

  /* 主题切换后颜色已固化在 option 里，只能整块重画（数据还挂在节点上，不用重取） */
  function redrawCharts() {
    charts.forEach(function (c) { c.inst.dispose(); c.el.__inst = null; });
    charts = [];
    mountCharts(document);
  }

  var rzTimer = 0;
  window.addEventListener('resize', function () {
    clearTimeout(rzTimer);
    rzTimer = setTimeout(function () {
      charts.forEach(function (c) { c.inst.resize(); });
    }, 120);
  });

`;
