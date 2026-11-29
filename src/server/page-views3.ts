/**
 * 视图（三）：对比与系统。
 *
 * 拆出来的原因同样是 400 行守卫。对比视图只读 `/api/compare`（服务端算差异），
 * 系统视图只读 `/api/overview` + `/api/health` —— 两者都不在客户端做聚合。
 */
export const BOARD_VIEWS_COMPARE = `
  /* ── 对比 ─────────────────────────────────────────────────── */
  function viewCompare(root) {
    var q = state.q || {};
    var sel = [];
    return guard(Promise.all([api('/api/reports?limit=100'), api('/api/compare' +
      (q.a ? '?a=' + encodeURIComponent(q.a) + '&b=' + encodeURIComponent(q.b || '') : ''))])).then(function (both) {
      var list = both[0].reports;
      var data = both[1];
      clear(root);
      var bar3 = el('div', 'toolbar');
      function picker(label, which) {
        var wrap = el('div');
        wrap.style.display = 'flex';
        wrap.style.alignItems = 'center';
        wrap.style.gap = '6px';
        wrap.appendChild(el('span', 'hint', label));
        var s = document.createElement('select');
        s.className = 'ghost';
        s.style.minWidth = '220px';
        s.style.maxWidth = '320px';
        s.style.padding = '6px 8px';
        list.forEach(function (r) {
          var op = document.createElement('option');
          op.value = r.name;
          op.textContent = r.name + ' · ' + pct(r.passRate);
          if (data[which] && data[which].name === r.name) op.selected = true;
          s.appendChild(op);
        });
        s.onchange = function () {
          var a = which === 'a' ? s.value : (data.a ? data.a.name : '');
          var b = which === 'b' ? s.value : (data.b ? data.b.name : '');
          location.hash = '#/compare?a=' + encodeURIComponent(a) + '&b=' + encodeURIComponent(b);
        };
        wrap.appendChild(s);
        return wrap;
      }
      bar3.appendChild(picker('基准', 'a'));
      bar3.appendChild(picker('候选', 'b'));
      bar3.appendChild(el('span', 'hint', 'A → B：绿=修好，红=退步'));
      root.appendChild(bar3);

      if (!data.a || !data.b) {
        root.appendChild(emptyBox('至少需要两份报告才能对比', '先跑两次 eval，或从评测列表里点进来。', 'harness eval --save'));
        return;
      }
      var diff = (data.b.passRate - data.a.passRate) * 100;
      var cards = el('div', 'cards');
      function card(k, v, h, cls) {
        var c = el('div', 'card ' + (cls || ''));
        c.appendChild(el('div', 'k', k));
        c.appendChild(el('div', 'v', v));
        if (h) c.appendChild(el('div', 'h', h));
        cards.appendChild(c);
      }
      card('A 基准', pct(data.a.passRate), data.a.passed + '/' + data.a.total + ' · ' + when(data.a.finishedAt));
      card('B 候选', pct(data.b.passRate), data.b.passed + '/' + data.b.total + ' · ' + when(data.b.finishedAt));
      card('通过率变化', (diff >= 0 ? '+' : '') + diff.toFixed(1) + 'pt', diff >= 0 ? '变好了' : '退步了', diff > 0 ? 'ok' : diff < 0 ? 'bad' : '');
      card('翻面用例', data.changed, 'A→B 结果不同的条数', data.changed > 0 ? 'warn' : 'ok');
      card('token 差', (data.b.tokens - data.a.tokens >= 0 ? '+' : '') + tok(data.b.tokens - data.a.tokens),
        'A ' + tok(data.a.tokens) + ' → B ' + tok(data.b.tokens));
      root.appendChild(cards);

      var p = panel('逐用例翻面', data.cases.length + ' 条用例，' + data.changed + ' 条结果变了');
      p.body.className = 'body flush';
      var tb = el('table', 'tbl');
      var thead = el('thead');
      var hr = el('tr');
      ['用例', 'A', 'B', '变化'].forEach(function (h) { hr.appendChild(el('th', '', h)); });
      thead.appendChild(hr);
      tb.appendChild(thead);
      var body2 = el('tbody');
      data.cases.forEach(function (c) {
        if (c.a === c.b) return;
        var tr = el('tr');
        tr.appendChild(el('span') && (function () { var td = el('td'); td.appendChild(el('span', 'name', c.name)); return td; })());
        function face(v) {
          var td = el('td');
          td.appendChild(v === null ? pill('缺席', 'warn') : pill(v ? '通过' : '失败', v ? 'ok' : 'bad'));
          return td;
        }
        tr.appendChild(face(c.a));
        tr.appendChild(face(c.b));
        var td3 = el('td');
        td3.appendChild(pill(c.a === true && c.b === false ? '退步' : c.a === false && c.b === true ? '修好' : '新入/退出', c.a === true && c.b === false ? 'bad' : 'ok'));
        tr.appendChild(td3);
        body2.appendChild(tr);
      });
      if (body2.children.length === 0) {
        tb.appendChild(body2);
        p.body.appendChild(emptyBox('两份报告的用例结果完全一致', '没有翻面的用例。看通过率是否变了 —— 那说明用例集本身不同。'));
      } else {
        tb.appendChild(body2);
        p.body.appendChild(tb);
      }
      root.appendChild(p);
    });
  }
`;
