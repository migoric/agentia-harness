/**
 * 控制台的客户端内核：工具函数、路由、鉴权、命令面板、自动刷新。
 *
 * 从 `page/shell.ts` 拆出来的唯一原因是文件长度守卫（400 行）。它整体仍然活在那个
 * 模板字面量里，所以**同样不许出现反引号与美元花括号** —— 反引号会当场截断外层
 * 字符串，而 TS 报的是一句看不懂的「Module declaration names may only use quoted
 * strings」。这里是这个仓库里最容易踩的一次坑，写在这里提醒下一个人。
 */
import { BOARD_WIDGETS } from './widgets.js';

export const BOARD_CORE = `
${BOARD_WIDGETS}
  /* ── 基础工具 ─────────────────────────────────────────────── */
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    /* 传节点就挂上去，传字符串才设文本。少了这一行，el('td', '', pill(...))
       会得到 [object HTMLSpanElement] —— 而源码看上去完全正确。 */
    if (text instanceof Node) n.appendChild(text);
    else if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); return n; }
  function key() { return sessionStorage.getItem('harness-key') || ''; }
  function api(path, opt) {
    var headers = {};
    var k = key();
    if (k) headers.authorization = 'Bearer ' + k;
    return fetch(path, { headers: headers, cache: 'no-store' }).then(function (r) {
      if (r.status === 401) { var e = new Error('unauthorized'); e.status = 401; throw e; }
      if (!r.ok) {
        return r.text().then(function (t) {
          var msg = t;
          try { msg = JSON.parse(t).error || t; } catch (ignored) {}
          throw new Error(r.status + ' · ' + String(msg).slice(0, 200));
        });
      }
      return r.json();
    });
  }
  function guard(p) {
    return p.catch(function (e) {
      if (e && e.status === 401) { askKey(); return new Promise(function () {}); }
      throw e;
    });
  }
  function pct(v) { return typeof v === 'number' && isFinite(v) ? (v * 100).toFixed(1) + '%' : '—'; }
  function money(v) { return typeof v === 'number' ? '$' + v.toFixed(4) : '未知'; }
  function tok(v) {
    if (typeof v !== 'number' || !isFinite(v)) return '—';
    // 差值可以是负数（对比页的 token 差），符号要保留，量级按绝对值算
    var sign = v < 0 ? '-' : '';
    var n = Math.abs(v);
    if (n >= 1000000) return sign + (n / 1000000).toFixed(2) + 'M';
    if (n >= 1000) return sign + (n / 1000).toFixed(1) + 'k';
    return sign + String(n);
  }
  function bytes(v) {
    if (typeof v !== 'number') return '—';
    if (v >= 1073741824) return (v / 1073741824).toFixed(2) + ' GB';
    if (v >= 1048576) return (v / 1048576).toFixed(1) + ' MB';
    if (v >= 1024) return (v / 1024).toFixed(0) + ' KB';
    return v + ' B';
  }
  function when(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function ago(ms) {
    var s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 5) return '刚刚';
    if (s < 60) return s + ' 秒前';
    if (s < 3600) return Math.round(s / 60) + ' 分钟前';
    if (s < 86400) return Math.round(s / 3600) + ' 小时前';
    return Math.round(s / 86400) + ' 天前';
  }
  function pill(text, kind) { return el('span', 'pill ' + (kind || ''), text); }
  function bar(rate) {
    var b = el('div', 'bar ' + (rate >= 1 ? '' : rate >= 0.6 ? 'warn' : 'bad'));
    var i = el('i');
    i.style.width = Math.max(2, Math.min(100, rate * 100)) + '%';
    b.appendChild(i);
    return b;
  }
  function toast(msg) {
    var t = document.getElementById('toast');
    t.textContent = msg;
    t.className = 'toast on';
    setTimeout(function () { t.className = 'toast'; }, 1800);
  }
  function copy(text) {
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(function () { toast('已复制'); });
    else toast(text);
  }
  function cell(v, cls) {
    if (v instanceof Node) { if (cls) v.className = (v.className ? v.className + ' ' : '') + cls; return v; }
    if (v && typeof v === 'object' && v.text !== undefined) {
      var n = el('span', v.cls || cls || '', v.text);
      if (v.title) n.title = v.title;
      return n;
    }
    return el('span', cls || '', v);
  }
  /* ── 路由 ─────────────────────────────────────────────────── */
  var TITLES = {
    overview: ['总览', '这一版资产跑得怎么样'],
    runs: ['评测', '每一次 eval 的报告，点进去看逐条用例'],
    compare: ['对比', '两次评测之间，哪些用例翻了面'],
    cycles: ['RSI 轮次', '每一轮提了什么、验证结果、有没有被门拦下'],
    ledger: ['决策账本', '每一次采纳/拒绝的原始记录与行级差异'],
    system: ['系统', '工作区、资产、读数后端与预算窗口']
  };
  function parseHash() {
    var raw = (location.hash || '#/overview').replace(/^#/, '');
    var qi = raw.indexOf('?');
    var qs = '';
    if (qi >= 0) { qs = raw.slice(qi + 1); raw = raw.slice(0, qi); }
    var parts = raw.split('/').filter(function (s) { return s !== ''; });
    var q = {};
    qs.split('&').forEach(function (pair) {
      if (!pair) return;
      var eq = pair.indexOf('=');
      var k = eq < 0 ? pair : pair.slice(0, eq);
      var val = eq < 0 ? '' : pair.slice(eq + 1);
      try { q[decodeURIComponent(k)] = decodeURIComponent(val); } catch (ignored) { q[k] = val; }
    });
    return { parts: parts, q: q };
  }
  function mark() {
    var r = state.route;
    Array.prototype.forEach.call(nav.querySelectorAll('a'), function (a) {
      if (a.getAttribute('data-route') === r) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    });
  }
  function setTitle(t, s) { ttl.textContent = t; sub.textContent = s || ''; document.title = 'harness · ' + t; }
  function route() {
    var h = parseHash();
    state.parts = h.parts;
    state.q = h.q;
    state.route = ['overview', 'runs', 'compare', 'cycles', 'ledger', 'system'].indexOf(h.parts[0]) >= 0 ? h.parts[0] : 'overview';
    var t = TITLES[state.route] || ['控制台', ''];
    setTitle(t[0], t[1]);
    mark();
    render();
  }
  function render(silent) {
    if (!silent) clear(view).appendChild(el('div', 'skeleton'));
    var p;
    if (state.route === 'overview') p = viewOverview(view);
    else if (state.route === 'runs') p = state.parts[1] ? viewRun(view, state.parts[1]) : viewRuns(view);
    else if (state.route === 'compare') p = viewCompare(view);
    else if (state.route === 'cycles') p = state.parts[1] ? viewCycle(view, state.parts[1]) : viewCycles(view);
    else if (state.route === 'ledger') p = viewLedger(view);
    else p = viewSystem(view);
    guard(Promise.resolve(p)).then(function () {
      state.at = Date.now();
      liveText('更新于 ' + ago(state.at));
      // 视图已经把节点插进文档了，这时候 init 才量得到宽度（见 page/chart.ts）
      mountCharts(view);
    }).catch(function (e) {
      clear(view);
      var box = emptyBox('载入失败', String(e.message || e), null);
      box.appendChild(el('p', '', '检查服务端日志，或点右上角「刷新」重试。'));
      view.appendChild(box);
      liveText('出错了');
    });
  }
  function liveText(t) { document.getElementById('livetext').textContent = t; }

  /* ── 鉴权 ─────────────────────────────────────────────────── */
  function askKey() {
    clear(view);
    var box = el('div', 'auth');
    box.appendChild(el('h2', '', '需要访问凭据'));
    box.appendChild(el('p', '', '这个服务配了鉴权。key 只存在本标签页的 sessionStorage 里，不会发到别处。'));
    var input = document.createElement('input');
    input.type = 'password';
    input.placeholder = '粘贴 key（只填 key，不含 Bearer）';
    var btn = el('button', '', '载入');
    btn.type = 'submit';
    var form = el('form');
    form.appendChild(input); form.appendChild(btn);
    form.onsubmit = function (e) {
      e.preventDefault();
      // 占位提示以前写的是「authorization: Bearer …」，于是有人照着把整条 header
      // 粘进来，请求头变成「Bearer Bearer xxx」，一律 401 —— 而这是唯一一种会失败的
      // 填法。现在提示改了，同时把可能带进来的前缀剥掉：容忍两种粘法，别让人靠猜。
      // 反斜杠要写两条：这一段在模板字面量里，单个反斜杠 + s 是无效转义，会被吃成 s
      // （于是正则变成「Bearers 一个加号」，谁也匹配不到）。这里曾经就这么错过一次。
      var v = input.value.trim().replace(/^Bearer\\s+/i, '');
      sessionStorage.setItem('harness-key', v);
      route();
    };
    box.appendChild(form);
    view.appendChild(box);
    input.focus();
  }

  /* ── 命令面板 ─────────────────────────────────────────────── */
  var palette = document.getElementById('palette');
  var pinput = document.getElementById('pinput');
  var plist = document.getElementById('plist');
  var items = [];
  var cursor = 0;
  function paletteData() {
    var out = [
      { label: '总览', hint: 'overview', href: '#/overview' },
      { label: '评测报告', hint: 'runs', href: '#/runs' },
      { label: '两份报告对比', hint: 'compare', href: '#/compare' },
      { label: 'RSI 轮次', hint: 'cycles', href: '#/cycles' },
      { label: '决策账本', hint: 'ledger', href: '#/ledger' },
      { label: '系统信息', hint: 'system', href: '#/system' }
    ];
    var cached = state.cache.runs || [];
    cached.slice(0, 12).forEach(function (r) {
      out.push({ label: r.name, hint: pct(r.passRate) + ' · ' + r.passed + '/' + r.total, href: '#/runs/' + encodeURIComponent(r.name) });
    });
    var cyc = state.cache.cycles || [];
    cyc.slice(0, 8).forEach(function (c) {
      out.push({ label: c.cycleId, hint: '采纳 ' + c.accepted + '/' + c.verified, href: '#/cycles/' + encodeURIComponent(c.cycleId) });
    });
    return out;
  }
  function drawPalette() {
    var q = pinput.value.trim().toLowerCase();
    var all = paletteData();
    items = all.filter(function (it) {
      return q === '' || (it.label + ' ' + it.hint).toLowerCase().indexOf(q) >= 0;
    }).slice(0, 40);
    if (cursor >= items.length) cursor = 0;
    clear(plist);
    items.forEach(function (it, i) {
      var li = el('li', '', it.label);
      li.appendChild(el('small', '', it.hint));
      if (i === cursor) li.setAttribute('aria-selected', 'true');
      li.onclick = function () { location.hash = it.href.slice(1); closePalette(); };
      plist.appendChild(li);
    });
  }
  function openPalette() {
    palette.className = 'palette on';
    pinput.value = '';
    cursor = 0;
    drawPalette();
    pinput.focus();
  }
  function closePalette() { palette.className = 'palette'; }
  pinput.oninput = function () { cursor = 0; drawPalette(); };
  pinput.onkeydown = function (e) {
    if (e.key === 'ArrowDown') { cursor = Math.min(cursor + 1, items.length - 1); drawPalette(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { cursor = Math.max(cursor - 1, 0); drawPalette(); e.preventDefault(); }
    else if (e.key === 'Enter') {
      var it = items[cursor];
      if (it) { location.hash = it.href.slice(1); closePalette(); }
    } else if (e.key === 'Escape') closePalette();
  };
  palette.onclick = function (e) { if (e.target === palette) closePalette(); };

  /* ── 全局交互 ─────────────────────────────────────────────── */
  document.addEventListener('keydown', function (e) {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); }
    else if (e.key === 'Escape' && palette.className.indexOf('on') >= 0) closePalette();
    else if (e.key === '/' && document.activeElement.tagName !== 'INPUT') {
      e.preventDefault();
      document.getElementById('q').focus();
    }
  });
  document.getElementById('q').onkeydown = function (e) {
    if (e.key !== 'Enter') return;
    var v = this.value.trim();
    if (state.route === 'runs' || state.route === 'overview') location.hash = '#/runs' + (v ? '?q=' + encodeURIComponent(v) : '');
    else if (v) location.hash = '#/runs?q=' + encodeURIComponent(v);
  };
  document.getElementById('refresh').onclick = function () { state.cache = {}; render(); };
  document.getElementById('theme').onclick = function () {
    var light = document.body.className !== 'light';
    document.body.className = light ? 'light' : '';
    localStorage.setItem('harness-theme', light ? 'light' : 'dark');
    /* 图表的颜色是 init 时从 CSS 变量读出来固化进 option 的（canvas 不认 var()），
       所以换主题必须重画，否则深色页面上还是浅色的轴文字。 */
    redrawCharts();
  };
  if (localStorage.getItem('harness-theme') === 'light') document.body.className = 'light';
  window.addEventListener('hashchange', route);

  // 自动刷新：只在列表/概览上跑，每 20s；页面在后台时跳过（省电，也不会让
  // 一堆隐藏标签页同时打服务）
  function beat() {
    if (document.hidden) return;
    if (['overview', 'runs', 'cycles', 'ledger'].indexOf(state.route) < 0) return;
    if (state.parts[1]) return;
    state.cache = {};
    render(true);
  }
  state.timer = setInterval(beat, 20000);
  state.ticker = setInterval(function () {
    if (state.at) liveText('更新于 ' + ago(state.at));
  }, 10000);

`;
