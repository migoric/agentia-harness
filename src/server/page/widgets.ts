/**
 * 客户端的小部件：表格、键值表、面板、空状态。
 *
 * 与 `page/core.ts` 同属那段内联脚本（同一个闭包），拆开只为满足 400 行守卫。
 * 它们刻意**不含业务判断** —— 业务口径（谁算"通过"、成本缺失怎么显示）留在视图里，
 * 这里只负责"把节点摆整齐"，否则同一个数字在不同页面会算出不同的样子。
 */
export const BOARD_WIDGETS = `
  function table(headers, rows, opt) {
    var o = opt || {};
    var t = el('table', 'tbl');
    var head = el('thead');
    var hr = el('tr');
    headers.forEach(function (h) {
      var label = h && h.label !== undefined ? h.label : h;
      var th = el('th', h && h.cls ? h.cls : '', label);
      if (h && h.title) th.title = h.title;
      hr.appendChild(th);
    });
    head.appendChild(hr);
    t.appendChild(head);
    var body = el('tbody');
    rows.forEach(function (cells, idx) {
      var tr = el('tr');
      if (o.onRow) { tr.className = 'click'; tr.onclick = function () { o.onRow(idx); }; }
      cells.forEach(function (c) {
        var td = el('td');
        // 单元格的 cls 必须落在 td 上，不能只落到内层 span。
        // num（text-align:right）和 spread（width:100%）都是**表格单元**的属性：
        // 写在行内 span 上，右对齐和撑宽对两者都不生效 —— 结果就是表头右对齐、
        // 内容却按 td 的默认左对齐排，一列数字看着左右不成线。
        var cls = c && typeof c === 'object'
          ? ((c.cls || '') + (c.num ? ' num' : '')).trim()
          : '';
        if (cls) td.className = cls;
        td.appendChild(cell(c));
        tr.appendChild(td);
      });
      body.appendChild(tr);
    });
    t.appendChild(body);
    return t;
  }
  /* ── 两个通过率的口径 ────────────────────────────────────── */
  /*
   * 报告里有两个都叫「通过」的数，分母不同：
   *
   * - passed / total —— **用例级**，一条用例过半样本通过才算这条过；
   * - passRate —— **采样级**微平均，分子分母都是样本次数（见 evals/report.ts）。
   *
   * samples === 1 时两者逐位相同，并排写没事；样本多于一次时就会出现
   * 「13 / 16 条通过 · 75.0%」这种看着像算错的组合（真值是 24 / 32 次）。
   * 判据不读 samples 字段 —— 库后端没有这一列 —— 直接看 passRate × total
   * 是否等于 passed：不等就说明有采样在分母里。
   */
  function sampledRun(r) {
    return r && r.total > 0 && Math.abs(r.passRate * r.total - r.passed) > 0.5;
  }
  /* 卡片副标题（不带百分比，别和卡片上那个大数重复） */
  function passLabel(r) {
    return sampledRun(r)
      ? r.total + ' 条用例 · 率按采样次数算'
      : r.passed + ' / ' + r.total + ' 条用例';
  }
  /* 一行里既要说通过数又要说百分比时用它，两个口径分开写 */
  function passLine(r) {
    return sampledRun(r)
      ? r.total + ' 条用例 · ' + pct(r.passRate) + '（按采样次数算）'
      : r.passed + ' / ' + r.total + ' 条通过 · ' + pct(r.passRate);
  }
  /*
   * 明细在手时给精确的样本级分子分母。老报告没写 passedSamples 就退回用例级
   * 说法 —— 拿「passed ? 1 : 0」顶替会编出一个既不是样本级也不是用例级的数。
   */
  function passFit(r) {
    var total = 0, passed = 0, any = false, complete = true;
    (r.cases || []).forEach(function (c) {
      var n = c.samples || 1;
      if (n > 1) any = true;
      total += n;
      if (c.passedSamples === undefined) {
        if (n > 1) complete = false;
        passed += c.passed ? 1 : 0;
      } else {
        passed += c.passedSamples;
      }
    });
    return any && complete
      ? passed + ' / ' + total + ' 次通过 · ' + r.total + ' 条用例'
      : r.passed + ' / ' + r.total + ' 条用例';
  }
  function kv(pairs) {
    var d = el('div', 'kv');
    pairs.forEach(function (p) {
      if (p === null) return;
      var row = el('div');
      row.appendChild(el('span', 'k', p[0]));
      row.appendChild(el('span', 'v', p[1] === null || p[1] === undefined ? '—' : p[1]));
      d.appendChild(row);
    });
    return d;
  }
  function panel(title, hint) {
    var p = el('section', 'panel');
    var h = el('header');
    h.appendChild(el('h2', '', title));
    var g = el('div', 'grow'); h.appendChild(g);
    if (hint) h.appendChild(el('span', 'hint', hint));
    p.appendChild(h);
    var body = el('div', 'body');
    p.appendChild(body);
    p.body = body;
    p.head = h;
    return p;
  }
  /* 一行读数：起点 / 现在 / 变化 / 代价 这类「同一句话的四个分句」。
     拆成药丸会让人以为它们是四个独立指标，而这里要表达的是一段变化。 */
  function readout(items) {
    var d = el('div', 'stats');
    items.forEach(function (it) {
      var row = el('div');
      row.appendChild(el('span', 'k', it[0]));
      row.appendChild(el('span', 'v ' + (it[2] || ''), it[1]));
      d.appendChild(row);
    });
    return d;
  }
  function emptyBox(title, hint, cmd) {
    var b = el('div', 'empty');
    b.appendChild(el('div', 'big', title));
    if (hint) b.appendChild(el('div', '', hint));
    if (cmd) {
      var c = el('code', '', cmd);
      c.style.cursor = 'pointer';
      c.title = '点击复制';
      c.onclick = function () { copy(cmd); };
      b.appendChild(c);
    }
    return b;
  }

  /* ── 走势图：这里只准备数据，画交给 ECharts ──────────────── */
  /*
   * 从前这里手写 SVG，三件事都得自己做，而且每加一张图就要再做一遍：坐标换算与刻度
   * 选取、悬停命中（只能靠每点一个透明圈 + 原生 title）、以及「文字不能进 svg」——
   * preserveAspectRatio=none 会让线随卡片伸缩，同一个变换也把字形横向拉宽，
   * 看上去像"数字模糊"，实际是扁的。
   *
   * 现在职责收窄成一件事：把点摊平成 {at, value}，挂在容器节点上。
   * 真正 init 的是 page/chart.ts 的 mountCharts —— 必须等节点进了文档再 init，
   * 否则 echarts 读到的 clientWidth 是 0，画出来是空白。
   */
  function spark(points, pick) {
    var wrap = el('div', 'spark-wrap');
    var box = el('div', 'spark');
    box.setAttribute('data-chart', 'rate');
    box.__points = points.map(function (p) {
      return { at: p.finishedAt || null, value: pick(p) };
    });
    wrap.appendChild(box);
    return wrap;
  }

`;
