/**
 * 视图（一）：总览、评测列表、报告详情、对比。
 *
 * 与 `page.ts` 共用同一个 `<script>` 作用域（两者在同一个模板字面量里拼接），所以
 * 这里直接用那边的 `el` / `api` / `table` / `spark` 等工具函数，不重复声明 ——
 * 重复声明会让「同一个数字在概览与详情页长得不一样」。
 *
 * 三条视图层的规矩：
 *
 * - **每个数字都要能被点开**。看到「75.0%」之后，下一个问题必然是「哪几条没过」；
 *   让用户自己去另一个页签里搜，是把一次操作拆成三次。
 * - **空状态给命令，不给安慰**。「还没有报告」对使用者没有信息量，
 *   `harness eval --save` 才是他下一步要做的事（而且可以一键复制）。
 * - **不做客户端聚合**。通过率、计数、对比差异都由服务端算（`/api/overview`、
 *   `/api/compare`）：页面自己算会与 CLI 算出两个数，而"到底哪个对"没人答得上来。
 */
export const BOARD_VIEWS = `
  /* ── 总览 ─────────────────────────────────────────────────── */
  function viewOverview(root) {
    return guard(Promise.all([api('/api/overview'), api('/api/trend?limit=30')])).then(function (both) {
      var o = both[0];
      var trend = both[1].points || [];
      state.cache.runs = o.lastRun ? [o.lastRun] : [];
      document.getElementById('wsname').textContent = o.workspace.key;
      document.getElementById('backend').textContent =
        o.workspace.backend === 'postgres'
          ? 'Postgres · schema ' + o.workspace.schemaVersion
          : '文件后端 · .workspace';
      clear(root);

      var last = o.lastRun;
      var cards = el('div', 'cards');
      function card(k, v, hint, cls) {
        var c = el('div', 'card ' + (cls || ''));
        c.appendChild(el('div', 'k', k));
        c.appendChild(el('div', 'v', v));
        if (hint !== undefined && hint !== null) c.appendChild(el('div', 'h', hint));
        cards.appendChild(c);
        return c;
      }
      card('最新通过率', last ? pct(last.passRate) : '—',
        last ? last.passed + ' / ' + last.total + ' 条用例' : '还没有评测记录',
        last ? (last.passRate >= 1 ? 'ok' : last.passRate >= 0.6 ? 'warn' : 'bad') : '');
      card('评测报告', o.counts.reports, o.counts.evals + ' 条用例 · ' + o.workspace.backend);
      card('RSI 轮次', o.counts.cycles,
        o.lastCycle ? '最近：采纳 ' + o.lastCycle.accepted + ' / 验证 ' + o.lastCycle.verified : '还没跑过 rsi');
      card('生效采纳', o.counts.liveAccepted, '账本里未被回滚的采纳');
      card('预算窗口', o.spend ? money(o.spend.usd) : '—',
        o.spend ? tok(o.spend.tokens) + ' token · ' + o.spend.runs + ' 轮' : '没有窗口记录');
      card('工作区占用', bytes(o.bytes), o.workspace.workspaceDir, null);
      root.appendChild(cards);

      /* 走势 */
      var pTrend = panel('通过率走势', trend.length ? '最近 ' + trend.length + ' 次评测' : '暂无数据');
      if (trend.length === 0) {
        pTrend.body.appendChild(emptyBox('还没有可画的走势', '跑一次评测，这条线就出来了。', 'harness eval --save'));
      } else {
        pTrend.body.appendChild(spark(trend, function (t) { return t.passRate; }));
        var legend = el('div', 'chips');
        legend.style.marginTop = '8px';
        var first = trend[0];
        var lastP = trend[trend.length - 1];
        legend.appendChild(pill('起点 ' + pct(first.passRate), 'accent'));
        legend.appendChild(pill('现在 ' + pct(lastP.passRate), lastP.passRate >= first.passRate ? 'ok' : 'bad'));
        var delta = (lastP.passRate - first.passRate) * 100;
        legend.appendChild(pill((delta >= 0 ? '+' : '') + delta.toFixed(1) + 'pt', delta >= 0 ? 'ok' : 'bad'));
        legend.appendChild(pill('token 均值 ' + tok(Math.round(trend.reduce(function (s, t) { return s + t.tokens; }, 0) / trend.length)), ''));
        pTrend.body.appendChild(legend);
      }
      root.appendChild(pTrend);

      var two = el('div');
      two.style.display = 'grid';
      two.style.gridTemplateColumns = 'repeat(auto-fit,minmax(340px,1fr))';
      two.style.gap = '16px';

      /* 最近一次评测 */
      var pRuns = panel('最近一次评测', last ? when(last.finishedAt) : '');
      if (!last) {
        pRuns.body.appendChild(emptyBox('还没有报告', '评测结果落在 .workspace/reports/，看板只读它。', 'harness eval --save'));
      } else {
        var head = el('div', 'detail-head');
        var left = el('div');
        var nm = el('div', 't', last.name);
        nm.style.cursor = 'pointer';
        nm.onclick = function () { location.hash = '#/runs/' + encodeURIComponent(last.name); };
        left.appendChild(nm);
        left.appendChild(el('div', 'meta',
          (last.agent || '未记 agent') + ' · ' + (last.model || '未记模型') + ' · ' + tok(last.tokens) + ' token · ' + money(last.costUsd)));
        head.appendChild(left);
        pRuns.body.appendChild(head);
        var line = el('div');
        line.style.marginTop = '10px';
        line.appendChild(bar(last.passRate));
        pRuns.body.appendChild(line);
        pRuns.body.appendChild(el('div', 'h', pct(last.passRate) + ' 通过 · ' + last.passed + '/' + last.total));
        var btn = el('button', 'ghost', '看逐条用例 →');
        btn.style.marginTop = '10px';
        btn.onclick = function () { location.hash = '#/runs/' + encodeURIComponent(last.name); };
        pRuns.body.appendChild(btn);
        if (o.counts.reports > 1) {
          var cmp = el('button', 'ghost', '和上一次比');
          cmp.style.margin = '10px 0 0 8px';
          cmp.onclick = function () { location.hash = '#/compare'; };
          pRuns.body.appendChild(cmp);
        }
      }
      two.appendChild(pRuns);

      /* 最近一轮 RSI */
      var pCyc = panel('最近一轮 RSI', o.lastCycle ? when(o.lastCycle.at) : '');
      if (!o.lastCycle) {
        pCyc.body.appendChild(emptyBox('还没有轮次', 'RSI 每跑一轮会落一份记录，这里显示最近那份。', 'harness rsi --rounds 3'));
      } else {
        var c = o.lastCycle;
        pCyc.body.appendChild(kv([
          ['轮次', c.cycleId],
          ['验证 / 采纳', c.verified + ' / ' + c.accepted],
          ['采纳的提案', c.acceptedIds.length ? c.acceptedIds.join(', ') : '无'],
          ['目标', c.targets.length ? c.targets.join(', ') : '—'],
          ['token', c.tokens === undefined || c.tokens === null ? '未知' : tok(c.tokens)],
          ['成本', c.costUsd === undefined || c.costUsd === null ? '未知' : money(c.costUsd)]
        ]));
        var go = el('button', 'ghost', '看这一轮的提案与门禁 →');
        go.style.marginTop = '10px';
        go.onclick = function () { location.hash = '#/cycles/' + encodeURIComponent(c.cycleId); };
        pCyc.body.appendChild(go);
      }
      two.appendChild(pCyc);
      root.appendChild(two);

      /* 运行状态 */
      var pState = panel('运行状态', '资产指纹变了但进程没重启时，评测证明的是旧资产');
      var drift = o.assets.drift;
      pState.body.appendChild(kv([
        ['资产指纹（进程）', o.assets.running],
        ['资产指纹（磁盘）', o.assets.onDisk === null ? '读不动' : o.assets.onDisk],
        ['漂移', drift === null ? '未知（磁盘读不动）' : drift ? '有漂移 · 该重启 serve' : '一致'],
        ['worker', o.worker && o.worker.running ? '在跑（pid ' + (o.worker.lock ? o.worker.lock.pid : '?') + '）' : '空闲'],
        ['队列', (o.queue ? o.queue.queued : 0) + ' / ' + (o.queue ? o.queue.maxQueue : '?') + ' · ' + (o.queue && o.queue.running ? '有请求在跑' : '空闲')],
        ['读数后端', o.workspace.backend === 'postgres' ? 'Postgres（schema ' + o.workspace.schemaVersion + '）' : '文件（.workspace）']
      ]));
      root.appendChild(pState);
    });
  }

  /* ── 评测列表 ─────────────────────────────────────────────── */
  function viewRuns(root) {
    var q = state.q || {};
    var onlyFailed = q.onlyFailed === '1';
    var text = q.q || '';
    var qs = [];
    if (text) qs.push('q=' + encodeURIComponent(text));
    if (onlyFailed) qs.push('onlyFailed=1');
    qs.push('limit=100');
    return guard(api('/api/reports?' + qs.join('&'))).then(function (data) {
      state.cache.runs = data.reports;
      clear(root);
      var bar2 = el('div', 'toolbar');
      var group = el('div', 'chips');
      var all = el('button', 'chip', '全部 ' + (onlyFailed || text ? '' : '(' + data.total + ')'));
      all.setAttribute('aria-pressed', !onlyFailed && !text ? 'true' : 'false');
      all.onclick = function () { location.hash = '#/runs'; };
      group.appendChild(all);
      var bad = el('button', 'chip', '只看未全过');
      bad.setAttribute('aria-pressed', onlyFailed ? 'true' : 'false');
      bad.onclick = function () { location.hash = '#/runs?onlyFailed=1' + (text ? '&q=' + encodeURIComponent(text) : ''); };
      group.appendChild(bad);
      if (text) {
        var f = el('span', 'pill accent', '搜索：' + text);
        f.style.cursor = 'pointer';
        f.title = '点掉这个筛选';
        f.onclick = function () { location.hash = '#/runs' + (onlyFailed ? '?onlyFailed=1' : ''); };
        group.appendChild(f);
      }
      bar2.appendChild(group);
      bar2.appendChild(el('div', 'grow'));
      bar2.appendChild(el('span', 'hint', '共 ' + data.total + ' 份'));
      var cmp = el('button', 'ghost', '对比最近两次');
      cmp.onclick = function () { location.hash = '#/compare'; };
      bar2.appendChild(cmp);
      root.appendChild(bar2);

      if (data.invalid && data.invalid.length > 0) {
        var warn2 = panel('有 ' + data.invalid.length + ' 份报告读不动', '原件仍在磁盘上，看板不会替它编一个摘要');
        var ul = el('ul');
        ul.style.margin = '0';
        ul.style.paddingLeft = '18px';
        data.invalid.forEach(function (i) {
          var li = el('li', '', i.name + ' —— ' + i.reason);
          li.className = 'mono';
          ul.appendChild(li);
        });
        warn2.body.appendChild(ul);
        root.appendChild(warn2);
      }

      var p = panel('评测报告', '新的在前 · 点一行看逐条用例');
      if (data.reports.length === 0) {
        p.body.appendChild(emptyBox('没有匹配的报告',
          onlyFailed ? '所有报告都全过了 —— 这是好消息。' : '评测报告落在 .workspace/reports/',
          onlyFailed ? null : 'harness eval --save'));
      } else {
        var t = table(
          [{ label: '报告' }, { label: '通过率' }, { label: '用例', cls: 'num' },
           { label: 'token', cls: 'num' }, { label: '成本', cls: 'num' },
           { label: 'agent / 模型' }, { label: '时间', cls: 'num' }],
          data.reports.map(function (r) {
            return [
              { text: r.name, cls: 'name' },
              { text: pct(r.passRate) + (r.passRate >= 1 ? ' ✓' : ''), cls: r.passRate >= 1 ? 'ok' : r.passRate >= 0.6 ? '' : 'bad' },
              { text: r.passed + '/' + r.total, cls: 'num' },
              { text: tok(r.tokens), cls: 'num' },
              { text: money(r.costUsd), cls: 'num' },
              { text: (r.agent || '—') + ' · ' + (r.model || '—'), cls: 'muted' },
              { text: when(r.finishedAt), cls: 'num muted' }
            ];
          }),
          { onRow: function (i) { location.hash = '#/runs/' + encodeURIComponent(data.reports[i].name); } }
        );
        p.body.className = 'body flush';
        p.body.appendChild(t);
      }
      root.appendChild(p);
    });
  }

  /* ── 报告详情 ─────────────────────────────────────────────── */
  function viewRun(root, name) {
    return guard(api('/api/reports/' + encodeURIComponent(name))).then(function (data) {
      var r = data.run;
      clear(root);
      var head = el('div', 'detail-head');
      var box = el('div');
      box.appendChild(el('div', 't', r.name));
      var bits = [
        r.agent || '未记 agent',
        r.model || '未记模型',
        r.finishedAt ? when(r.finishedAt) : '未记结束时间',
        'schema v' + r.schemaVersion
      ];
      box.appendChild(el('div', 'meta', bits.join(' · ')));
      head.appendChild(box);
      head.appendChild(el('div', 'grow'));
      var again = el('button', 'ghost', '和上一次比');
      again.onclick = function () { location.hash = '#/compare?b=' + encodeURIComponent(r.name); };
      head.appendChild(again);
      var back = el('button', 'ghost', '← 返回列表');
      back.onclick = function () { location.hash = '#/runs'; };
      head.appendChild(back);
      root.appendChild(head);

      var cards = el('div', 'cards');
      function card(k, v, h, cls) {
        var c = el('div', 'card ' + (cls || ''));
        c.appendChild(el('div', 'k', k));
        // 长值（指纹、路径）走等宽小字号：截断一个 hash 等于没显示，而卡片高度
        // 不能因为换行而参差不齐
        var vEl = el('div', 'v' + (String(v).length >= 10 ? ' hash' : ''), v);
        vEl.title = String(v);
        c.appendChild(vEl);
        if (h) c.appendChild(el('div', 'h', h));
        cards.appendChild(c);
      }
      card('通过率', pct(r.passRate), r.passed + ' / ' + r.total, r.passRate >= 1 ? 'ok' : r.passRate >= 0.6 ? 'warn' : 'bad');
      card('token', tok(r.tokens), '整轮累计');
      card('成本', money(r.costUsd), r.costKnown ? null : '模型未定价 —— 这是「不知道」不是 0');
      card('路由准确率', r.routeAccuracy === undefined ? '—' : pct(r.routeAccuracy), r.routeCases === undefined ? null : r.routeCases + ' 条声明了 route');
      card('资产指纹', r.assetsFingerprint ? r.assetsFingerprint.slice(0, 12) : '—', '跑这一份时的资产');
      root.appendChild(cards);

      var p = panel('逐条用例', r.cases.length + ' 条 · 点一行展开任务与失败原文');
      p.body.className = 'body flush';
      var onlyBad = el('button', 'chip', '只看失败');
      onlyBad.setAttribute('aria-pressed', 'false');
      onlyBad.style.margin = '10px 14px 0';

      var t = el('table', 'tbl');
      var thead = el('thead');
      var hr = el('tr');
      ['用例', '结果', 'token', '轮次', '耗时', '路由'].forEach(function (h, i) {
        var th = el('th', i >= 2 ? 'num' : '', h);
        hr.appendChild(th);
      });
      thead.appendChild(hr);
      t.appendChild(thead);
      var tb = el('tbody');

      function rowOf(c, idx) {
        var tr = el('tr', 'click');
        var c1 = el('td');
        c1.appendChild(el('span', 'name', c.name));
        if (c.failures && c.failures.length) {
          // 通过但带 failures = 重复采样里有样本没过（passed 是过半判定）。
          // 这两种情况必须长得不一样，否则人会去修一条本来已经过的用例
          var dot = c.passed
            ? pill('采样含失败', 'warn')
            : pill(String(c.failures.length) + ' 处断言未过', 'bad');
          dot.style.marginLeft = '8px';
          c1.appendChild(dot);
        }
        tr.appendChild(c1);
        var c2 = el('td');
        c2.appendChild(pill(c.passed ? '通过' : '失败', c.passed ? 'ok' : 'bad'));
        tr.appendChild(c2);
        tr.appendChild(el('td', 'num', tok(c.tokens)));
        tr.appendChild(el('td', 'num', c.iterations));
        tr.appendChild(el('td', 'num', c.durationMs === undefined ? '—' : (c.durationMs / 1000).toFixed(1) + 's'));
        tr.appendChild(el('td', 'muted', c.routedTo || '—'));
        var detail = el('tr');
        detail.style.display = 'none';
        var td = el('td');
        td.colSpan = 6;
        td.style.padding = '0 14px 14px';
        var inner = el('div');
        if (c.task) {
          var tb2 = el('div', 'taskbox', c.task);
          inner.appendChild(tb2);
        }
        if (c.failures && c.failures.length) {
          var ul2 = el('ul', 'fail-list');
          c.failures.forEach(function (f) { ul2.appendChild(el('li', '', f)); });
          inner.appendChild(ul2);
        }
        if (c.excerpt) {
          var ex = el('div', 'taskbox');
          ex.appendChild(el('strong', '', '模型输出（裁剪）：'));
          ex.appendChild(document.createTextNode(c.excerpt));
          inner.appendChild(ex);
        }
        var facts = [];
        if (c.stopReason) facts.push('stopReason ' + c.stopReason);
        if (c.peakContextTokens !== undefined) facts.push('峰值上下文 ' + tok(c.peakContextTokens));
        if (c.compactions !== undefined) facts.push('压缩 ' + c.compactions + ' 次');
        if (c.toolCalls !== undefined) facts.push('工具调用 ' + c.toolCalls);
        if (c.samples !== undefined) facts.push('采样 ' + (c.passedSamples || 0) + '/' + c.samples);
        if (facts.length) inner.appendChild(el('div', 'meta', facts.join(' · ')));
        if (c.traceId) {
          var tid = el('div', 'meta');
          tid.appendChild(document.createTextNode('trace '));
          var code = el('code', '', c.traceId);
          code.title = '点击复制：harness trace ' + c.traceId;
          code.style.cursor = 'pointer';
          code.onclick = function (ev) { ev.stopPropagation(); copy('harness trace ' + c.traceId); };
          tid.appendChild(code);
          inner.appendChild(tid);
        }
        td.appendChild(inner);
        detail.appendChild(td);
        tr.onclick = function () {
          detail.style.display = detail.style.display === 'none' ? '' : 'none';
        };
        return [tr, detail];
      }

      r.cases.forEach(function (c, i) {
        var pair = rowOf(c, i);
        tb.appendChild(pair[0]);
        tb.appendChild(pair[1]);
      });
      t.appendChild(tb);
      p.body.appendChild(t);
      onlyBad.onclick = function () {
        var on = onlyBad.getAttribute('aria-pressed') !== 'true';
        onlyBad.setAttribute('aria-pressed', on ? 'true' : 'false');
        onlyBad.textContent = on ? '显示全部' : '只看失败';
        Array.prototype.forEach.call(tb.children, function (tr, i) {
          if (i % 2 === 0) {
            var c = r.cases[i / 2];
            tr.style.display = !on || !c.passed ? '' : 'none';
            if (tr.style.display === 'none' && tr.nextSibling) tr.nextSibling.style.display = 'none';
          }
        });
      };
      // 工具条放在表格上方而不是塞进 header：header 里已经有计数与说明，
      // 再加一个按钮在窄屏上会把说明挤掉
      var tb3 = el('div', 'toolbar');
      tb3.style.padding = '10px 14px';
      tb3.appendChild(onlyBad);
      tb3.appendChild(el('div', 'grow'));
      tb3.appendChild(el('span', 'hint', '点一行展开任务原文与失败断言'));
      p.body.insertBefore(tb3, p.body.firstChild);
      root.appendChild(p);

      if (!data.rawAvailable) {
        var lost = panel('原件已不在', '库里只有摘要，报告文件已从磁盘移除 —— 逐条明细来自入库时的拷贝');
        lost.body.appendChild(el('p', 'muted', '这不是错误：回填之后删掉 .workspace/reports/ 是允许的，库里的读数仍然可查。'));
        root.appendChild(lost);
      }
    });
  }

`;
