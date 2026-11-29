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
        if (c && typeof c === 'object' && c.num) td.className = 'num';
        td.appendChild(cell(c));
        tr.appendChild(td);
      });
      body.appendChild(tr);
    });
    t.appendChild(body);
    return t;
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
  function spark(points, pick) {
    var NS = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', 'spark');
    svg.setAttribute('viewBox', '0 0 640 124');
    svg.setAttribute('preserveAspectRatio', 'none');
    var W = 640, H = 124, L = 30, R = 8, T = 10, B = 22;
    var iw = W - L - R, ih = H - T - B;
    var n = points.length;
    if (n === 0) return svg;
    var vals = points.map(pick);
    var lo = 0, hi = 1;
    var v = function (val) { return T + ih - ((val - lo) / (hi - lo)) * ih; };
    [0, 0.25, 0.5, 0.75, 1].forEach(function (g) {
      var y = v(g);
      var line = document.createElementNS(NS, 'line');
      line.setAttribute('class', 'grid');
      line.setAttribute('x1', L); line.setAttribute('x2', W - R);
      line.setAttribute('y1', y); line.setAttribute('y2', y);
      svg.appendChild(line);
      var tx = document.createElementNS(NS, 'text');
      tx.setAttribute('x', 2); tx.setAttribute('y', y + 3);
      tx.textContent = Math.round(g * 100) + '%';
      svg.appendChild(tx);
    });
    var step = n > 1 ? iw / (n - 1) : 0;
    var d = '';
    var area = '';
    vals.forEach(function (val, i) {
      var x = L + step * i;
      var y = v(val);
      d += (i === 0 ? 'M' : 'L') + x.toFixed(1) + ' ' + y.toFixed(1) + ' ';
    });
    area = d + 'L' + (L + step * (n - 1)).toFixed(1) + ' ' + (T + ih) + ' L' + L + ' ' + (T + ih) + ' Z';
    var ap = document.createElementNS(NS, 'path');
    ap.setAttribute('class', 'area');
    ap.setAttribute('d', area);
    svg.appendChild(ap);
    var lp = document.createElementNS(NS, 'path');
    lp.setAttribute('class', 'line');
    lp.setAttribute('d', d);
    svg.appendChild(lp);
    vals.forEach(function (val, i) {
      var c = document.createElementNS(NS, 'circle');
      c.setAttribute('class', 'pt ' + (val >= 1 ? 'ok' : val < 0.6 ? 'bad' : ''));
      c.setAttribute('cx', (L + step * i).toFixed(1));
      c.setAttribute('cy', v(val).toFixed(1));
      c.setAttribute('r', n > 40 ? 1.6 : 2.6);
      var tip = document.createElementNS(NS, 'title');
      tip.textContent = points[i].name + ' · ' + pct(val);
      c.appendChild(tip);
      svg.appendChild(c);
    });
    return svg;
  }

`;
