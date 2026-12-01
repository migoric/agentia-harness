/**
 * 报告详情里的「逐条用例」表。
 *
 * 拆成独立文件只为满足 400 行守卫（`page/views-overview.ts` 已到上限）。它和 `page-views2`、
 * `page-views3` 一样，最终被拼进同一段内联脚本，共享同一个闭包。
 *
 * 这一页真正的阅读面是**展开后的那一段**：任务原文、模型输出、失败断言、stopReason
 * 与 trace 叠在一起。原先这些都直接铺在表格行里，于是出现两个问题 ——
 *
 * 1. 详情与数据行同色同基线，读不出「这是上面那条用例的正文」；
 * 2. 详情的左边界比 taskbox 里的文字还靠左 9px，一段文字里出现两条左对齐线，
 *    最下面那行 trace 看起来像掉在表格外面。
 *
 * 所以详情收进一个带竖线的容器：竖线从用例名下方起始，所有内容统一缩进到竖线右侧。
 * 行首的三角是 CSS 画的，不依赖字体里有没有 ▸。
 */
export const BOARD_VIEWS_CASES = `
  function casesPanel(cases, rawCases) {
    /* 读数（副作用 / 记忆键 / 判官）只在报告原件里有 —— 库里的摘要给「列表页」用，
       而这一页要的是「这条用例到底带着什么条件跑、验了什么」。没做进 RunCase 是刻意的：
       世界快照是任意结构，进库要开一列 JSONB，而它的读法只有这一个页面用得上。 */
    var rawByName = {};
    (rawCases || []).forEach(function (c) {
      if (c && c.name) rawByName[c.name] = c;
    });
    var p = panel('逐条用例', cases.length + ' 条');
    p.body.className = 'body flush';

    var bar = el('div', 'case-bar');
    var onlyBad = el('button', 'chip', '只看失败');
    onlyBad.setAttribute('aria-pressed', 'false');
    bar.appendChild(onlyBad);
    bar.appendChild(el('div', 'grow'));
    bar.appendChild(el('span', 'hint', '点一行展开任务原文与失败断言'));
    p.body.appendChild(bar);

    var t = el('table', 'tbl');
    var thead = el('thead');
    var hr = el('tr');
    /* 表头集中成一份：详情行的 colSpan 要取自它的长度。以前两处各写一个数字，
       加「工具」列时表头改成 7、colSpan 还停在 6 —— 展开后那一段比表格窄一格 */
    var HEAD = [['用例', ''], ['结果', ''], ['token', 'num'], ['轮次', 'num'],
      ['工具', 'num'], ['耗时', 'num'], ['路由', '']];
    HEAD.forEach(function (h) {
      hr.appendChild(el('th', h[1], h[0]));
    });
    thead.appendChild(hr);
    t.appendChild(thead);
    var tb = el('tbody');

    function rowOf(c) {
      var tr = el('tr', 'click');
      var c1 = el('td');
      c1.appendChild(el('span', 'caret'));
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
      // el() 的第三参是文本，传节点会被 toString 成 [object HTMLSpanElement]
      var c2 = el('td');
      c2.appendChild(pill(c.passed ? '通过' : '失败', c.passed ? 'ok' : 'bad'));
      tr.appendChild(c2);
      tr.appendChild(el('td', 'num', tok(c.tokens)));
      tr.appendChild(el('td', 'num', c.iterations));
      /* 工具调用次数单列一列：它回答的是「到底有没有动手」，而这件事在只看
         「通过/未通过」时完全看不出来 —— 一条话术满分但一次工具都没调的用例，
         与一条真的查了账的用例，在这里第一次长得不一样。
         破折号是「没这个读数」（老报告 / 老服务），与 0（跑了没调）刻意不同。 */
      tr.appendChild(
        el('td', c.toolCalls === undefined ? 'num muted' : 'num',
          c.toolCalls === undefined ? '—' : c.toolCalls)
      );
      tr.appendChild(el('td', 'num', c.durationMs === undefined ? '—' : (c.durationMs / 1000).toFixed(1) + 's'));
      tr.appendChild(el('td', 'muted', c.routedTo || '—'));

      var detail = el('tr', 'detail-row');
      detail.style.display = 'none';
      var td = el('td', 'detail');
      td.colSpan = HEAD.length;
      var box = el('div', 'case-detail');
      if (c.task) box.appendChild(el('div', 'taskbox', c.task));
      if (c.failures && c.failures.length) {
        var ul2 = el('ul', 'fail-list');
        c.failures.forEach(function (f) { ul2.appendChild(el('li', '', f)); });
        box.appendChild(ul2);
      }
      if (c.excerpt) {
        var ex = el('div', 'taskbox');
        ex.appendChild(el('div', 'cap', '模型输出（裁剪）'));
        ex.appendChild(document.createTextNode(c.excerpt));
        box.appendChild(ex);
      }
      /* 原始读数（effects / memoryKeys / judge）都在这一个对象上。必须**先取**再用：
         这里是 var，声明会提到块首，用到未赋值的就是 undefined 上的属性读取 ——
         整块详情会因此渲染不出来，而不是只少一段 */
      var raw = rawByName[c.name] || {};
      /* 外部状态：这条用例断言「世界应该变成什么样」，而模型自己说了什么不算数。
         通过的也显示 —— 一条 effects 断言如果从来没被看过，它就是一条谁也不敢信的断言 */
      var fx = raw.effects;
      if (fx && fx.length) {
        var fxBox = el('div', 'taskbox');
        fxBox.appendChild(el('div', 'cap', '外部状态（工具桩世界）'));
        fx.forEach(function (e) {
          var has = e.actual !== undefined;
          var agree = has && String(e.actual) === String(e.expected);
          var line = el('div', 'meta');
          line.appendChild(el('code', 'tid', e.path));
          line.appendChild(document.createTextNode(
            '  ' + (has ? String(e.actual) : '（没有这个键）') + ' → '
          ));
          line.appendChild(el('span', agree ? 'ok' : 'bad', String(e.expected)));
          fxBox.appendChild(line);
        });
        box.appendChild(fxBox);
      }
      /* 判官的不合格项要单独列出来：非门控的用例里它不进 failures（那是刻意的），
         但人打开一条用例，最想知道的恰恰是「它到底嫌哪一句」 */
      if (raw.judge && raw.judge.misses && raw.judge.misses.length) {
        var jb = el('div', 'taskbox');
        jb.appendChild(el('div', 'cap', '判官：不合格项'));
        raw.judge.misses.forEach(function (m) {
          jb.appendChild(el('div', 'meta', m));
        });
        box.appendChild(jb);
      }
      var facts = [];
      if (raw.memoryKeys && raw.memoryKeys.length) facts.push('记忆 ' + raw.memoryKeys.join(', '));
      /* 判官：给的是「几条满足 + 有没有参与判定」。不写分数比例是因为清单可能只有
         3 条，67% 与 2/3 相比后者更能让人判断「它到底嫌哪一条」—— 而不合格项就在下面 */
      if (raw.judge) {
        facts.push(
          raw.judge.error
            ? '判官未给出结论'
            : '判官 ' + raw.judge.yes + '/' + raw.judge.total + (raw.judge.gate ? '（参与判定）' : '')
        );
      }
      if (c.stopReason) facts.push('stopReason ' + c.stopReason);
      if (c.peakContextTokens !== undefined) facts.push('峰值上下文 ' + tok(c.peakContextTokens));
      if (c.compactions !== undefined) facts.push('压缩 ' + c.compactions + ' 次');
      if (c.toolCalls !== undefined) facts.push('工具调用 ' + c.toolCalls);
      if (c.samples !== undefined) facts.push('采样 ' + (c.passedSamples || 0) + '/' + c.samples);
      if (facts.length) box.appendChild(el('div', 'meta', facts.join(' · ')));
      if (c.traceId) {
        var tid = el('div', 'meta');
        tid.appendChild(el('span', 'lbl', 'trace'));
        var code = el('code', 'tid', c.traceId);
        code.title = '点击复制：harness trace ' + c.traceId;
        code.style.cursor = 'pointer';
        code.onclick = function (ev) { ev.stopPropagation(); copy('harness trace ' + c.traceId); };
        tid.appendChild(code);
        box.appendChild(tid);
      }
      td.appendChild(box);
      detail.appendChild(td);

      tr.onclick = function () {
        var open = detail.style.display === 'none';
        detail.style.display = open ? '' : 'none';
        tr.className = open ? 'click open' : 'click';
      };
      return [tr, detail];
    }

    cases.forEach(function (c) {
      var pair = rowOf(c);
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
          var c = cases[i / 2];
          tr.style.display = !on || !c.passed ? '' : 'none';
          if (tr.style.display === 'none' && tr.nextSibling) tr.nextSibling.style.display = 'none';
        }
      });
    };
    return p;
  }

`;
