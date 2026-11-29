/**
 * 客户端的小部件：表格、键值表、面板、空状态。
 *
 * 与 `page-core.ts` 同属那段内联脚本（同一个闭包），拆开只为满足 400 行守卫。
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

  /* ── 迷你图：通过率走势 ──────────────────────────────────── */
  /*
   * 无填充、无阴影、无每点圆标。理由不是审美：面积填充会把「0 到 100%」整块涂成
   * 强调色，读的人会以为那是"得分密度"；每个点画圆则让 30 个点变成一串珠子，
   * 真正的信息（拐点在哪、最后落在哪）被淹没。只留 3 条水平参考线 + 末端一个点。
   *
   * 悬停提示仍要保留，所以每个点仍建一个 r=7 的透明圈接事件 —— 看得见的是线，
   * 摸得到的是点。
   *
   * **文字不放进 svg**：preserveAspectRatio="none" 是为了让折线随卡片宽度伸缩，
   * 但同一个变换也会作用于 svg 的 text 元素，640 的 viewBox 铺到 1500 的卡片上就把字形
   * 横向拉宽 2.3 倍 —— 看上去像"数字模糊"，实际是扁的（glyph 宽高比变形），
   * 9px 的字顶不住这个拉伸。所以坐标轴标签用绝对定位的 div 叠在 svg 上，
   * 只让线随宽度伸缩。
   */
  function spark(points, pick) {
    var NS = 'http://www.w3.org/2000/svg';
    var wrap = el('div', 'spark-wrap');
    var svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', 'spark');
    svg.setAttribute('viewBox', '0 0 640 132');
    svg.setAttribute('preserveAspectRatio', 'none');
    var W = 640, H = 128, L = 28, R = 6, T = 8, B = 26;
    var iw = W - L - R, ih = H - T - B;
    var n = points.length;
    if (n === 0) return wrap;
    wrap.appendChild(svg);
    var vals = points.map(pick);
    var v = function (val) { return T + ih - val * ih; };
    [0, 0.5, 1].forEach(function (g) {
      var y = v(g);
      var line = document.createElementNS(NS, 'line');
      line.setAttribute('class', g === 0 ? 'base' : 'grid');
      line.setAttribute('x1', L); line.setAttribute('x2', W - R);
      line.setAttribute('y1', y); line.setAttribute('y2', y);
      svg.appendChild(line);
      /* 纵向不缩放（height 固定 132 = viewBox 高），所以百分比定位与线精确对齐 */
      var lab = el('div', 'spark-y', Math.round(g * 100) + '%');
      lab.style.top = ((y / 132) * 100).toFixed(2) + '%';
      wrap.appendChild(lab);
    });
    var step = n > 1 ? iw / (n - 1) : 0;
    var d = '';
    vals.forEach(function (val, i) {
      d += (i === 0 ? 'M' : 'L') + (L + step * i).toFixed(1) + ' ' + v(val).toFixed(1) + ' ';
    });
    var lp = document.createElementNS(NS, 'path');
    lp.setAttribute('class', 'line');
    lp.setAttribute('d', d);
    svg.appendChild(lp);
    vals.forEach(function (val, i) {
      var cx = (L + step * i).toFixed(1);
      var cy = v(val).toFixed(1);
      var hit = document.createElementNS(NS, 'circle');
      hit.setAttribute('class', 'hit');
      hit.setAttribute('cx', cx); hit.setAttribute('cy', cy); hit.setAttribute('r', 7);
      var tip = document.createElementNS(NS, 'title');
      tip.textContent = points[i].name + ' · ' + pct(val);
      hit.appendChild(tip);
      svg.appendChild(hit);
      if (i === n - 1) {
        var c = document.createElementNS(NS, 'circle');
        c.setAttribute('class', 'pt ' + (val >= 1 ? 'ok' : val < 0.6 ? 'bad' : ''));
        c.setAttribute('cx', cx); c.setAttribute('cy', cy); c.setAttribute('r', 2.4);
        svg.appendChild(c);
      }
    });
    // 横向时间轴只标首尾：三十个刻度标全会变成一条糊掉的灰带，而这一屏要回答的
    // 只是「跨度多长」。中间那段的顺序由连线本身表达。
    [[points[0], 'start'], [points[n - 1], 'end']].forEach(function (pair) {
      var pt = pair[0];
      if (!pt || !pt.finishedAt) return;
      var tx = el('div', 'spark-x', when(pt.finishedAt));
      // L / W 是 viewBox 单位，换算成百分比才和拉伸后的线对齐
      if (pair[1] === 'start') tx.style.left = ((L / W) * 100).toFixed(2) + '%';
      else tx.style.right = ((R / W) * 100).toFixed(2) + '%';
      wrap.appendChild(tx);
    });
    return wrap;
  }

`;
