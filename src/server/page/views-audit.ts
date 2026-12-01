/**
 * 视图（二）：RSI 轮次、单轮详情、决策账本、系统。
 *
 * 与 `page/views-overview.ts` 分开只是文件长度守卫（400 行）—— 逻辑上它们是同一层：
 * 共用 `page/shell.ts` 里的 `el` / `api` / `table` / `panel` 等工具函数。
 *
 * 这三个视图回答的是同一类问题：**"当初为什么这么改"**。所以它们都以
 * 「原文 + 差异 + 门禁理由」为主，而不是以图表为主 —— 图表适合看趋势，不适合
 * 看"这一条提案被哪句话拦下了"。
 */
export const BOARD_VIEWS_EXTRA = `
  /* ── 行级 diff（LCS）─────────────────────────────────────── */
  function lineDiff(before, after) {
    var a = String(before || '').split('\\n');
    var b = String(after || '').split('\\n');
    // 提示词/技能文件是几十行量级；超过 400 行就不做 LCS（O(n*m) 会把页面卡住），
    // 退化成"整段替换"的展示 —— 宁可少给信息，也不要让页面转圈
    if (a.length > 400 || b.length > 400) {
      return a.map(function (l) { return { t: 'del', s: l }; })
        .concat(b.map(function (l) { return { t: 'add', s: l }; }));
    }
    var dp = [];
    for (var i = 0; i <= a.length; i++) { dp.push(new Array(b.length + 1).fill(0)); }
    for (var i2 = a.length - 1; i2 >= 0; i2--) {
      for (var j = b.length - 1; j >= 0; j--) {
        dp[i2][j] = a[i2] === b[j] ? dp[i2 + 1][j + 1] + 1 : Math.max(dp[i2 + 1][j], dp[i2][j + 1]);
      }
    }
    var out = [];
    var x = 0, y = 0;
    while (x < a.length && y < b.length) {
      if (a[x] === b[y]) { out.push({ t: 'ctx', s: a[x] }); x++; y++; }
      else if (dp[x + 1][y] >= dp[x][y + 1]) { out.push({ t: 'del', s: a[x] }); x++; }
      else { out.push({ t: 'add', s: b[y] }); y++; }
    }
    while (x < a.length) { out.push({ t: 'del', s: a[x] }); x++; }
    while (y < b.length) { out.push({ t: 'add', s: b[y] }); y++; }
    return out;
  }
  function diffNode(before, after) {
    var pre = el('pre', 'diff');
    var rows = lineDiff(before, after);
    var added = 0, removed = 0;
    rows.forEach(function (r) {
      if (r.t === 'add') added++;
      if (r.t === 'del') removed++;
      var span = el('span', r.t, (r.t === 'add' ? '+ ' : r.t === 'del' ? '- ' : '  ') + r.s + '\\n');
      pre.appendChild(span);
    });
    var wrap = el('div');
    var meta = el('div', 'chips');
    meta.style.marginBottom = '6px';
    meta.appendChild(pill('+' + added, 'ok'));
    meta.appendChild(pill('-' + removed, 'bad'));
    if (added === 0 && removed === 0) meta.appendChild(pill('无文本变化', ''));
    wrap.appendChild(meta);
    wrap.appendChild(pre);
    return wrap;
  }

  /* ── 轮次列表 ─────────────────────────────────────────────── */
  function viewCycles(root) {
    return guard(api('/api/rsi/cycles?limit=200')).then(function (data) {
      state.cache.cycles = data.cycles;
      clear(root);
      var accepted = data.cycles.filter(function (c) { return c.accepted > 0; });
      var bar2 = el('div', 'toolbar');
      bar2.appendChild(el('span', 'hint', data.cycles.length + ' 轮 · 其中 ' + accepted.length + ' 轮有采纳'));
      bar2.appendChild(el('div', 'grow'));
      var goLedger = el('button', 'ghost', '看决策账本');
      goLedger.onclick = function () { location.hash = '#/ledger'; };
      bar2.appendChild(goLedger);
      root.appendChild(bar2);

      var p = panel('RSI 轮次', '新的在前 · 点一行看那轮的提案与被拦的原因');
      if (data.cycles.length === 0) {
        p.body.appendChild(emptyBox('还没有轮次记录', 'RSI 每跑一轮会落一份 cycle 记录。', 'harness rsi --rounds 3 --repeat 3'));
      } else {
        p.body.className = 'body flush';
        p.body.appendChild(table(
          [{ label: '轮次' }, { label: '时间', cls: 'num' }, { label: '验证', cls: 'num' },
           { label: '采纳', cls: 'num' }, { label: '目标' }, { label: 'token', cls: 'num' },
           { label: '成本', cls: 'num' }],
          data.cycles.map(function (c) {
            return [
              { text: c.cycleId + (c.dryRun ? ' · dry-run' : ''), cls: 'name nw' },
              { text: when(c.at), cls: 'num muted nw' },
              { text: c.verified, cls: 'num' },
              { text: c.accepted, cls: 'num' + (c.accepted > 0 ? ' ok' : ' muted') },
              { text: c.targets.join(', ') || '—', cls: 'muted spread' },
              { text: c.tokens === undefined || c.tokens === null ? '—' : tok(c.tokens), cls: 'num' },
              { text: c.costUsd === undefined || c.costUsd === null ? '—' : money(c.costUsd), cls: 'num' }
            ];
          }),
          { onRow: function (i) { location.hash = '#/cycles/' + encodeURIComponent(data.cycles[i].cycleId); } }
        ));
      }
      root.appendChild(p);
    });
  }

  /* ── 单轮详情 ─────────────────────────────────────────────── */
  function viewCycle(root, id) {
    return guard(api('/api/rsi/cycles/' + encodeURIComponent(id))).then(function (data) {
      var c = data.cycle;
      clear(root);
      var head = el('div', 'detail-head');
      var box = el('div');
      box.appendChild(el('div', 't', c.cycleId));
      box.appendChild(el('div', 'meta',
        (c.at ? when(c.at) : '未记时间') + ' · ' + (c.dryRun ? 'dry-run（只验证不落盘）' : '真实轮次') +
        (c.shrink ? ' · 简化轮' : '') + ' · schema v' +
        (typeof c.schemaVersion === 'number' ? c.schemaVersion : typeof c.schema === 'number' ? c.schema : '?')));
      head.appendChild(box);
      head.appendChild(el('div', 'grow'));
      var back = el('button', 'ghost', '← 返回轮次');
      back.onclick = function () { location.hash = '#/cycles'; };
      head.appendChild(back);
      root.appendChild(head);

      var cards = el('div', 'cards');
      function card(k, v, h, cls) {
        var cc = el('div', 'card ' + (cls || ''));
        cc.appendChild(el('div', 'k', k));
        cc.appendChild(el('div', 'v', v));
        if (h) cc.appendChild(el('div', 'h', h));
        cards.appendChild(cc);
      }
      card('验证提案', c.verified, '这一轮试了几条改动');
      card('采纳', c.accepted, c.acceptedIds.length ? c.acceptedIds.join(', ') : '一条都没采纳', c.accepted > 0 ? 'ok' : '');
      card('目标', c.targets.length ? String(c.targets.length) : '—', c.targets.join(', ') || null);
      card('token', c.tokens === null || c.tokens === undefined ? '—' : tok(c.tokens), null);
      card('成本', c.costUsd === null || c.costUsd === undefined ? '未知' : money(c.costUsd), null);
      root.appendChild(cards);

      var p = panel('被验证的提案', '采纳 = 过了回归门；没采纳的那条会说明是哪道门拦的');
      p.body.className = 'body flush';
      var verified = c.verifiedDetail || [];
      if (verified.length === 0) {
        p.body.appendChild(emptyBox('这一轮没有验证记录', '可能是预算先耗尽了 —— 看 stopReason。'));
      } else {
        var t = el('table', 'tbl');
        var thead = el('thead');
        var hr = el('tr');
        ['提案', '目标', '基线', '候选', '结果', '门禁理由'].forEach(function (h) { hr.appendChild(el('th', '', h)); });
        thead.appendChild(hr);
        t.appendChild(thead);
        var tb = el('tbody');
        verified.forEach(function (v) {
          var tr = el('tr');
          var td0 = el('td');
          td0.appendChild(el('span', 'name', v.proposalId));
          tr.appendChild(td0);
          tr.appendChild(el('td', 'muted', v.target || '—'));
          tr.appendChild(el('td', 'num', v.baseline ? v.baseline.passed + '/' + v.baseline.total : '—'));
          tr.appendChild(el('td', 'num', v.after ? v.after.passed + '/' + v.after.total : '—'));
          var td4 = el('td');
          td4.appendChild(pill(v.adopted ? '采纳' : '拒绝', v.adopted ? 'ok' : 'bad'));
          tr.appendChild(td4);
          tr.appendChild(el('td', 'muted', v.gateReason || (v.adopted ? '—（已采纳）' : '—')));
          if (v.prediction) tr.title = '当初的预测：' + v.prediction;
          tb.appendChild(tr);
          if (v.patch && (v.patch.before !== undefined || v.patch.after !== undefined)) {
            var tr2 = el('tr');
            var td = el('td');
            td.colSpan = 6;
            td.style.padding = '10px 14px';
            td.appendChild(diffNode(v.patch.before, v.patch.after));
            tr2.appendChild(td);
            tb.appendChild(tr2);
          }
        });
        t.appendChild(tb);
        p.body.appendChild(t);
      }
      root.appendChild(p);
    });
  }

  /* ── 决策账本 ─────────────────────────────────────────────── */
  function viewLedger(root) {
    var q = state.q || {};
    var kind = q.kind || '';
    var status = q.status || '';
    var qs = ['limit=200'];
    if (kind) qs.push('kind=' + encodeURIComponent(kind));
    if (status) qs.push('status=' + encodeURIComponent(status));
    return guard(api('/api/rsi/journal?' + qs.join('&'))).then(function (data) {
      clear(root);
      var bar2 = el('div', 'toolbar');
      var chips = el('div', 'chips');
      function chip(label, href, on) {
        var b = el('button', 'chip', label);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
        b.onclick = function () { location.hash = href; };
        chips.appendChild(b);
      }
      chip('全部', '#/ledger', !kind && !status);
      chip('采纳 ' + data.accepted, '#/ledger?status=accepted' + (kind ? '&kind=' + kind : ''), status === 'accepted');
      chip('拒绝 ' + data.rejected, '#/ledger?status=rejected' + (kind ? '&kind=' + kind : ''), status === 'rejected');
      chips.appendChild(el('span', 'hint', '·'));
      chip('文本资产', '#/ledger?kind=asset' + (status ? '&status=' + status : ''), kind === 'asset');
      chip('代码补丁', '#/ledger?kind=code' + (status ? '&status=' + status : ''), kind === 'code');
      bar2.appendChild(chips);
      bar2.appendChild(el('div', 'grow'));
      bar2.appendChild(el('span', 'hint', '共 ' + data.total + ' 条 · append-only'));
      root.appendChild(bar2);

      if (data.entries.length === 0) {
        root.appendChild(emptyBox('账本为空', '每一条采纳/拒绝都会写一行，且永不改写。', 'harness rsi ledger'));
        return;
      }
      var list = el('div');
      list.style.display = 'flex';
      list.style.flexDirection = 'column';
      list.style.gap = '10px';
      data.entries.forEach(function (e) {
        var card2 = panel(
          '#' + (e.seq + 1) + ' · ' + e.proposalId,
          new Date(e.at).toLocaleString()
        );
        var head2 = card2.head;
        head2.insertBefore(pill(e.status === 'accepted' ? '采纳' : '拒绝', e.status === 'accepted' ? 'ok' : 'bad'), head2.querySelector('.hint'));
        if (e.reverted) head2.insertBefore(pill('回滚记录', 'warn'), head2.querySelector('.hint'));
        if (e.ablated) head2.insertBefore(pill('消融', 'accent'), head2.querySelector('.hint'));
        var body = card2.body;
        body.appendChild(kv([
          ['目标', e.target],
          ['类型', e.kind === 'code' ? '代码补丁（L2）' : '文本资产（L1）'],
          ['资产指纹', (e.assetsBefore || '?').slice(0, 10) + ' → ' + (e.assetsAfter || '?').slice(0, 10)]
        ]));
        // 原因与预测是**长文本**，放进 kv 会把标签列挤成一字一行 —— 单独成块
        var why = el('div', 'block');
        why.appendChild(el('b', '', '采纳 / 拒绝的原因'));
        why.appendChild(document.createTextNode(e.reason));
        body.appendChild(why);
        if (e.prediction) {
          var pred = el('div', 'block');
          pred.appendChild(el('b', '', '当初的预测'));
          pred.appendChild(document.createTextNode(e.prediction));
          body.appendChild(pred);
        }
        var det = el('details');
        det.style.marginTop = '10px';
        var sum = el('summary', 'mono', '展开 before / after 差异');
        sum.style.cursor = 'pointer';
        sum.style.fontSize = '12px';
        sum.style.color = 'var(--accent)';
        det.appendChild(sum);
        det.appendChild(diffNode(e.before, e.after));
        body.appendChild(det);
        list.appendChild(card2);
      });
      root.appendChild(list);
    });
  }

  /* ── 系统 ─────────────────────────────────────────────────── */
  function viewSystem(root) {
    return guard(Promise.all([api('/api/overview'), api('/health')])).then(function (both) {
      var o = both[0];
      var h = both[1];
      clear(root);
      var cards = el('div', 'cards');
      function card(k, v, hint, cls) {
        var c = el('div', 'card ' + (cls || ''));
        c.appendChild(el('div', 'k', k));
        c.appendChild(el('div', 'v', v));
        if (hint) c.appendChild(el('div', 'h', hint));
        cards.appendChild(c);
      }
      card('读数后端', o.workspace.backend === 'postgres' ? 'Postgres' : '文件',
        o.workspace.backend === 'postgres' ? 'schema ' + o.workspace.schemaVersion : '.workspace/*.json', 'ok');
      card('鉴权', h.auth === 'key' ? 'Bearer' : '回环', h.auth === 'key' ? '对外监听需要 key' : '只接受本机请求');
      card('队列', (o.queue ? o.queue.queued : 0) + '/' + (o.queue ? o.queue.maxQueue : '?'), '排队 + 在飞');
      card('占用', bytes(o.bytes), o.workspace.workspaceDir);
      root.appendChild(cards);

      var p = panel('工作区', o.workspace.root);
      p.body.appendChild(kv([
        ['工作区标识', o.workspace.key],
        ['appName', o.workspace.appName],
        ['资产指纹（进程）', o.assets.running],
        ['资产指纹（磁盘）', o.assets.onDisk === null ? '读不动' : o.assets.onDisk],
        ['资产漂移', o.assets.drift === null ? '未知' : o.assets.drift ? '有（该重启 serve）' : '一致'],
        ['用例 / 报告', o.counts.evals + ' / ' + o.counts.reports],
        ['轮次 / 账本', o.counts.cycles + ' / ' + o.counts.journalEntries],
        ['生效采纳', o.counts.liveAccepted],
        ['预算窗口', o.spend ? money(o.spend.usd) + ' · ' + tok(o.spend.tokens) + ' token · ' + o.spend.runs + ' 轮' : '无'],
        ['窗口起点', o.spend ? when(o.spend.startedAt) : '—'],
        ['启动时长', Math.round((o.queue ? o.queue.uptimeMs : 0) / 60000) + ' 分钟']
      ]));
      root.appendChild(p);

      var p2 = panel('这台服务的自描述', 'openapi 与路由表同源（判据 20）');
      var links = el('div', 'chips');
      var a1 = el('a', 'chip', 'GET /openapi.json');
      a1.href = '/openapi.json';
      a1.target = '_blank';
      links.appendChild(a1);
      var a2 = el('a', 'chip', 'GET /health');
      a2.href = '/health';
      a2.target = '_blank';
      links.appendChild(a2);
      p2.body.appendChild(links);
      var pre = el('pre', 'raw', JSON.stringify(h, null, 2));
      pre.style.marginTop = '10px';
      p2.body.appendChild(pre);
      root.appendChild(p2);

      var p3 = panel('常用命令', '点一下复制');
      var cmds = [
        'harness eval --save',
        'harness rsi --rounds 3 --repeat 3',
        'harness db sync',
        'harness db status',
        'harness report a.json b.json'
      ];
      var wrap = el('div', 'chips');
      cmds.forEach(function (c) {
        var b = el('button', 'chip', c);
        b.onclick = function () { copy(c); };
        wrap.appendChild(b);
      });
      p3.body.appendChild(wrap);
      root.appendChild(p3);
    });
  }
`;
