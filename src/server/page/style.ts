/**
 * 看板样式（dark 为默认，light 可切）。
 *
 * 约束没变：零外链（不引 CDN / 字体 / 图标库），颜色语义只表达状态，
 * 数字用等宽 + tabular-nums。布局改成圆角表面 + 留白 + 清晰层次。
 */
export const BOARD_STYLE = `
:root{
  --bg:#0a0c11; --surface:#11151d; --surface-2:#161b26; --surface-3:#1c2330;
  --line:#202735; --line2:#2c3647; --text:#edf1f7; --text-2:#c3ccda; --muted:#98a3b5; --dim:#667286;
  --accent:#7c9cff; --accent-2:#4fd6c8; --accent-soft:rgba(124,156,255,.14);
  --ok:#42d392; --warn:#f0b35b; --bad:#ff6b7d;
  --ok-soft:rgba(66,211,146,.13); --warn-soft:rgba(240,179,91,.13); --bad-soft:rgba(255,107,125,.13);
  --glow:rgba(124,156,255,.09); --top-bg:rgba(10,12,17,.78); --side-bg:rgba(13,16,23,.86);
  --code-bg:#0b0e14; --hover:rgba(255,255,255,.025);
  --radius:12px; --radius-sm:8px;
  --mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;
  --sans:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;
}
body.light{
  --bg:#f4f6fa; --surface:#ffffff; --surface-2:#f7f8fb; --surface-3:#eef1f6;
  --line:#e2e7ef; --line2:#cfd6e2; --text:#151a22; --text-2:#2c3442; --muted:#5a6577; --dim:#7c8799;
  --accent:#3d5fd9; --accent-2:#0f9b8e; --accent-soft:#eaefff;
  --ok:#178a56; --warn:#9a6a12; --bad:#c4324a;
  --ok-soft:#e5f6ed; --warn-soft:#fbf1dc; --bad-soft:#fce8ec;
  --glow:rgba(61,95,217,.07); --top-bg:rgba(244,246,250,.82); --side-bg:rgba(255,255,255,.88);
  --code-bg:#f6f8fb; --hover:rgba(15,20,30,.025);
}
*{box-sizing:border-box}
html,body{height:100%}
body{margin:0;background:var(--bg);color:var(--text);
  background-image:radial-gradient(1100px 520px at 78% -12%,var(--glow),transparent 62%);
  font:13.5px/1.55 var(--sans);-webkit-font-smoothing:antialiased}
a{color:var(--accent);text-decoration:none}
a:hover{color:var(--text)}
code,.mono{font-family:var(--mono);font-size:11.5px}
:focus-visible{outline:2px solid var(--accent-soft);outline-offset:2px;border-radius:4px}
.icon{flex:none;display:block}

/* ── 框架 ─────────────────────────────────────────────── */
.app{display:grid;grid-template-columns:236px minmax(0,1fr);min-height:100vh}
.side{position:sticky;top:0;height:100vh;display:flex;flex-direction:column;gap:2px;
  padding:18px 14px 14px;border-right:1px solid var(--line);background:var(--side-bg);
  backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);z-index:30}
.brand{display:flex;align-items:center;gap:10px;padding:0 8px 18px}
.logo{width:30px;height:30px;border-radius:9px;display:flex;flex-direction:column;justify-content:center;
  gap:3px;padding:0 7px;background:linear-gradient(135deg,var(--accent),var(--accent-2));
  box-shadow:0 4px 14px -4px var(--accent)}
.logo span{display:block;height:2px;border-radius:2px;background:rgba(255,255,255,.92)}
.logo span:nth-child(1){width:100%}.logo span:nth-child(2){width:72%}.logo span:nth-child(3){width:46%}
.brand-text{display:flex;align-items:baseline;gap:6px}
.brand-text b{font-family:var(--mono);font-size:14px;font-weight:650;letter-spacing:-.2px}
.brand-text span{font-size:10.5px;color:var(--dim);font-family:var(--mono)}
.ws{margin:0 4px 14px;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--surface)}
.ws .k{font-size:10.5px;color:var(--dim);margin-bottom:2px}
.ws .v{font-family:var(--mono);font-size:11.5px;color:var(--text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.nav{display:flex;flex-direction:column;gap:3px}
.nav a{display:flex;align-items:center;gap:10px;padding:8px 11px;border-radius:9px;color:var(--muted);
  font-size:12.5px;font-weight:450;transition:background .12s,color .12s}
.nav a .icon{opacity:.8}
.nav a:hover{background:var(--surface-2);color:var(--text)}
.nav a[aria-current]{background:var(--accent-soft);color:var(--text);font-weight:550}
.nav a[aria-current] .icon{color:var(--accent);opacity:1}
.side .spacer{flex:1}
.side .foot{display:flex;flex-direction:column;gap:7px;padding:12px 8px 0;border-top:1px solid var(--line)}
.badge{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--dim);font-family:var(--mono);
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.badge .dot{width:6px;height:6px;border-radius:50%;background:var(--ok);box-shadow:0 0 0 3px var(--ok-soft);flex:none}

.main{min-width:0;display:flex;flex-direction:column}
.top{position:sticky;top:0;z-index:20;display:flex;align-items:center;gap:10px;padding:14px 28px;
  border-bottom:1px solid var(--line);background:var(--top-bg);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px)}
.top-title h1{margin:0;font-size:18px;font-weight:650;letter-spacing:-.25px;line-height:1.25}
.top .sub{font-size:11.5px;color:var(--dim);margin-top:1px}
.top .grow{flex:1}
.search{display:flex;align-items:center;gap:8px;background:var(--surface);border:1px solid var(--line);
  border-radius:10px;padding:7px 10px;min-width:260px;color:var(--dim);transition:border-color .12s}
.search:focus-within{border-color:var(--accent)}
.search input{background:transparent;border:0;outline:0;color:var(--text);font:inherit;font-size:12.5px;width:100%}
.search input::placeholder{color:var(--dim)}
.search kbd{font-family:var(--mono);font-size:10px;color:var(--dim);border:1px solid var(--line);
  border-radius:5px;padding:1px 5px;background:var(--surface-2)}
.icon-btn{width:36px;height:36px;display:inline-flex;align-items:center;justify-content:center;
  background:var(--surface);border:1px solid var(--line);border-radius:10px;color:var(--muted);cursor:pointer;
  transition:color .12s,border-color .12s,background .12s}
.icon-btn:hover{color:var(--text);border-color:var(--line2);background:var(--surface-2)}
.wrap{padding:24px 28px 64px;display:flex;flex-direction:column;gap:16px;width:100%;max-width:1480px}

/* ── 按钮 / 标签 ──────────────────────────────────────── */
.ghost{display:inline-flex;align-items:center;gap:6px;background:var(--surface);border:1px solid var(--line);
  color:var(--text-2);border-radius:9px;padding:6px 11px;font-size:12px;font-family:inherit;cursor:pointer;
  transition:color .12s,border-color .12s,background .12s}
.ghost:hover{color:var(--text);border-color:var(--line2);background:var(--surface-2)}
.chips{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.chip{display:inline-flex;align-items:center;gap:5px;font-size:12px;padding:5px 11px;border-radius:8px;
  border:1px solid var(--line);color:var(--muted);cursor:pointer;background:var(--surface);font-family:inherit;
  transition:color .12s,border-color .12s,background .12s}
.chip:hover{color:var(--text);border-color:var(--line2)}
.chip[aria-pressed="true"]{color:var(--accent);border-color:transparent;background:var(--accent-soft);font-weight:550}
.chip.active-filter{color:var(--accent);border-color:var(--accent)}
.chips .sep{color:var(--dim);margin:0 2px}
.mono-chip{font-family:var(--mono);font-size:11.5px}
.pill{display:inline-flex;align-items:center;gap:4px;border-radius:6px;padding:1px 8px;
  font-size:11px;font-family:var(--mono);line-height:18px;border:1px solid transparent;
  background:var(--surface-2);color:var(--muted);white-space:nowrap}
.pill.ok{color:var(--ok);background:var(--ok-soft)}
.pill.bad{color:var(--bad);background:var(--bad-soft)}
.pill.warn{color:var(--warn);background:var(--warn-soft)}
.pill.accent{color:var(--accent);background:var(--accent-soft)}
.bar{height:6px;border-radius:99px;background:var(--surface-3);overflow:hidden;min-width:48px}
.bar > i{display:block;height:100%;border-radius:99px;background:var(--ok);transition:width .25s}
.bar.bad > i{background:var(--bad)} .bar.warn > i{background:var(--warn)}
.hint{font-size:11.5px;color:var(--dim)}
.muted{color:var(--muted)}
.row-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}
.mt8{margin-top:8px}.mt10{margin-top:10px}

/* ── 读数卡 ───────────────────────────────────────────── */
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(165px,1fr));gap:12px}
.card{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);padding:14px 16px;
  min-width:0;transition:border-color .12s}
.card:hover{border-color:var(--line2)}
.card .k{font-size:11.5px;color:var(--muted);line-height:1.4}
.card .v{font-size:23px;font-weight:600;margin-top:4px;font-family:var(--mono);
  font-variant-numeric:tabular-nums;letter-spacing:-.5px;line-height:1.2;color:var(--text);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.card .v.hash{font-size:13.5px;letter-spacing:0;font-weight:500;color:var(--text-2)}
.card .v.plain{font-family:var(--sans)}
.card .h{font-size:11px;color:var(--dim);margin-top:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.card.ok .v{color:var(--ok)} .card.warn .v{color:var(--warn)} .card.bad .v{color:var(--bad)}

/* ── 面板 ─────────────────────────────────────────────── */
.panel{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);overflow:hidden;
  box-shadow:0 1px 2px rgba(0,0,0,.12)}
.panel-head{display:flex;align-items:center;gap:10px;padding:13px 18px;border-bottom:1px solid var(--line);min-height:48px}
.panel-title{display:flex;align-items:center;gap:8px;min-width:0}
.panel-head h2{margin:0;font-size:13px;font-weight:600;white-space:nowrap}
.panel-head .hint{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.panel-head .grow{flex:1}
.panel-body{padding:16px 18px}
.panel-body.flush{padding:0}
.grid-2{display:grid;grid-template-columns:repeat(auto-fit,minmax(380px,1fr));gap:16px}
.stack{display:flex;flex-direction:column;gap:14px}
.toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
.toolbar .grow{flex:1}
.detail-head{display:flex;flex-wrap:wrap;align-items:flex-start;gap:10px;padding-top:2px}
.detail-title{min-width:0}
.detail-title .t{font-family:var(--mono);font-size:15px;font-weight:600;line-height:1.4;word-break:break-all}
.detail-title .meta{font-size:12px;color:var(--dim);margin-top:4px}
.detail-head .grow{flex:1}

/* 一行读数 */
.stats{display:flex;flex-wrap:wrap;margin-top:12px;padding-top:12px;border-top:1px solid var(--line)}
.stats > div{display:flex;align-items:baseline;gap:6px;padding:0 20px;border-left:1px solid var(--line)}
.stats > div:first-child{padding-left:0;border-left:0}
.stats .k{font-size:11.5px;color:var(--dim)}
.stats .v{font-family:var(--mono);font-size:12.5px;font-variant-numeric:tabular-nums;color:var(--text-2)}
.stats .v.ok{color:var(--ok)} .stats .v.bad{color:var(--bad)}

/* ── 表格 ─────────────────────────────────────────────── */
.table-wrap{overflow-x:auto}
table.tbl{width:100%;border-collapse:collapse;font-size:12.5px}
.tbl th{text-align:left;font-weight:550;font-size:11.5px;color:var(--muted);background:var(--surface-2);
  padding:10px 16px;border-bottom:1px solid var(--line);white-space:nowrap}
.tbl th.num{text-align:right}
.tbl td{padding:10px 16px;border-bottom:1px solid var(--line);vertical-align:middle}
.tbl tbody tr:hover{background:var(--hover)}
.tbl tbody tr:last-child td{border-bottom:0}
.tbl tr.click{cursor:pointer}
.tbl .muted{color:var(--muted)}
.tbl .name{font-family:var(--mono);font-size:12px;color:var(--text);font-weight:500;white-space:nowrap}
.tbl .ok{color:var(--ok)} .tbl .bad{color:var(--bad)} .tbl .warn{color:var(--warn)}
.tbl .nw{white-space:nowrap}
.tbl td.num{white-space:nowrap}
.tbl .spread{width:100%}
.tbl.flip th:first-child{width:100%}
.tbl.flip td{white-space:nowrap}
.tbl tr.detail-row:hover{background:none}
.tbl td.detail{padding:0 16px 14px}
.tbl tr.diff-row td{padding:0 16px 16px;background:transparent}
.caret{display:inline-block;width:0;height:0;margin-right:8px;vertical-align:2px;
  border-left:5px solid var(--dim);border-top:3.5px solid transparent;border-bottom:3.5px solid transparent;
  transition:transform .12s}
.tbl tr.open .caret{transform:rotate(90deg);border-left-color:var(--accent)}
.row-pill{margin-left:8px}
.case-bar{display:flex;align-items:center;gap:10px;padding:10px 16px;border-bottom:1px solid var(--line)}
.case-bar .grow{flex:1}
.case-detail{border-left:2px solid var(--line2);padding:6px 0 6px 14px}
.case-detail .meta{margin-top:8px;font-size:11.5px;color:var(--dim);line-height:1.6}
.case-detail .meta .lbl{display:inline-block;min-width:38px}
.taskbox{margin-top:10px;padding:10px 12px;border-left:2px solid var(--line2);border-radius:0 8px 8px 0;
  background:var(--surface-2);color:var(--text-2);font-size:12px;line-height:1.6;white-space:pre-wrap;
  word-break:break-word;overflow-wrap:anywhere}
.taskbox .cap{color:var(--dim);font-size:11px;margin-bottom:4px;font-family:var(--mono)}
.pre-wrap{white-space:pre-wrap;word-break:break-word}
.fail-list{margin:8px 0 0;padding-left:18px;color:var(--bad);font-size:12px}
.fail-list li{margin:3px 0}
.tid{font-size:11px;color:var(--accent);background:var(--surface-3);border:1px solid var(--line);
  padding:1px 6px;border-radius:5px;font-family:var(--mono)}
.tid.clickable{cursor:pointer}
.tid.clickable:hover{border-color:var(--accent)}
.effect-line{display:flex;flex-wrap:wrap;align-items:center;gap:4px;margin-top:4px}
.slice-bar{width:120px}

/* 键值 / 文本块 / diff */
.kv{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:0 28px}
.kv-row{display:grid;grid-template-columns:112px minmax(0,1fr);gap:12px;padding:8px 0;
  border-bottom:1px solid var(--line);align-items:start}
.kv-row .k{color:var(--muted);font-size:12px;white-space:nowrap;padding-top:1px}
.kv-row .v{font-family:var(--mono);font-size:12px;color:var(--text-2);word-break:break-word;line-height:1.55}
.block{margin-top:12px;padding:11px 14px;border-left:2px solid var(--accent);border-radius:0 8px 8px 0;
  background:var(--surface-2);font-size:12.5px;line-height:1.6}
.block b{display:block;font-size:11px;color:var(--dim);font-weight:500;margin-bottom:3px}
.diff-wrap .chips{margin-bottom:8px}
pre.diff{margin:0;background:var(--code-bg);border:1px solid var(--line);border-radius:8px;padding:11px 13px;
  overflow:auto;max-height:360px;font-family:var(--mono);font-size:11.5px;line-height:1.6;
  white-space:pre-wrap;word-break:break-word}
pre.diff .add{color:var(--ok)} pre.diff .del{color:var(--bad)} pre.diff .ctx{color:var(--dim)}
pre.raw{margin:12px 0 0;background:var(--code-bg);border:1px solid var(--line);border-radius:8px;
  padding:12px 14px;overflow:auto;max-height:420px;font-family:var(--mono);font-size:11px;line-height:1.6}
.ledger-diff{margin-top:12px}
.ledger-diff summary{cursor:pointer;color:var(--accent);font-size:12px;margin-bottom:10px;user-select:none}

/* ── 空状态 / 加载 / 错误 ─────────────────────────────── */
.empty{padding:42px 16px;text-align:center;color:var(--dim);font-size:12.5px}
.empty .big{font-size:13.5px;color:var(--text-2);margin-bottom:5px;font-weight:500}
.empty code{display:inline-block;margin-top:12px;background:var(--surface-2);border:1px solid var(--line);
  border-radius:8px;padding:6px 12px;color:var(--text);cursor:pointer;font-family:var(--mono);font-size:12px}
.empty code:hover{border-color:var(--accent)}
.invalid-list{margin:0;padding-left:18px;line-height:1.9}
.skeleton-stack{display:flex;flex-direction:column;gap:14px}
.skeleton>div,.block-skeleton{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);
  animation:pulse 1.4s ease-in-out infinite}
.cards-skeleton{display:grid;grid-template-columns:repeat(auto-fit,minmax(165px,1fr));gap:12px}
.cards-skeleton>div{height:88px}
.block-skeleton{height:200px}.block-skeleton.short{height:120px}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.55}}
.error-box{padding:20px 22px}
.error-title{display:flex;align-items:center;gap:8px;color:var(--bad);font-weight:600;font-size:13px}
.icon-dot{width:8px;height:8px;border-radius:50%;background:var(--bad)}
.error-box p{margin:8px 0 0;font-size:12.5px;color:var(--text-2)}
.auth{max-width:400px;margin:10vh auto;padding:26px;background:var(--surface);border:1px solid var(--line);
  border-radius:14px;box-shadow:0 24px 60px -24px rgba(0,0,0,.5)}
.auth h2{margin:0 0 6px;font-size:17px;font-weight:650}
.auth p{margin:0 0 16px;color:var(--dim);font-size:12.5px;line-height:1.65}
.auth input{width:100%;padding:10px 12px;border-radius:9px;border:1px solid var(--line2);
  background:var(--bg);color:var(--text);font:inherit;font-size:13px;margin-bottom:10px}
.auth input:focus{outline:none;border-color:var(--accent)}
.auth button{width:100%;padding:10px;border-radius:9px;border:0;background:var(--accent);
  color:#0a0c11;font:inherit;font-size:13px;font-weight:650;cursor:pointer}
.auth button:hover{filter:brightness(1.08)}

/* ── 走势图 / 选择器 / 运行面板 ───────────────────────── */
.spark-wrap{position:relative}
.spark{display:block;width:100%;height:190px}
.spark.missing{display:flex;align-items:center;justify-content:center;height:120px;
  border:1px dashed var(--line2);border-radius:10px;color:var(--dim);font-size:12px}
.run-head{cursor:pointer}
.run-name{font-family:var(--mono);font-size:13px;font-weight:600;color:var(--text);word-break:break-all}
.run-head:hover .run-name{color:var(--accent)}
.run-head .meta{font-size:11.5px;color:var(--dim);margin-top:4px}
.picker{display:flex;align-items:center;gap:8px}
.select{background:var(--surface);color:var(--text);font-size:12px;padding:6px 10px;border-radius:9px;
  min-width:230px;max-width:340px;border:1px solid var(--line);font-family:var(--mono)}
.select:hover{border-color:var(--line2)}

/* ── 覆盖层 ───────────────────────────────────────────── */
.palette{position:fixed;inset:0;z-index:80;display:flex;align-items:flex-start;justify-content:center;
  padding-top:12vh;background:rgba(4,6,10,.62);backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px)}
body.light .palette{background:rgba(20,26,36,.24)}
.palette-box{width:min(560px,92vw);background:var(--surface);border:1px solid var(--line2);border-radius:14px;
  overflow:hidden;box-shadow:0 28px 70px -12px rgba(0,0,0,.55)}
.palette-input{display:flex;align-items:center;gap:10px;padding:13px 16px;border-bottom:1px solid var(--line);
  color:var(--dim)}
.palette-input input{flex:1;border:0;outline:0;background:transparent;color:var(--text);font:inherit;font-size:14px}
.palette ul{list-style:none;margin:0;padding:6px;max-height:46vh;overflow:auto}
.palette li{display:flex;align-items:center;gap:8px;padding:9px 12px;border-radius:8px;cursor:pointer;font-size:12.5px}
.palette li[aria-selected="true"]{background:var(--accent-soft);color:var(--text)}
.palette li small{margin-left:auto;color:var(--dim);font-family:var(--mono);font-size:11px}
.palette .palette-empty{color:var(--dim);cursor:default;justify-content:center}
.toast{position:fixed;right:22px;bottom:22px;background:var(--surface-2);border:1px solid var(--line2);
  border-radius:10px;padding:9px 14px;font-size:12.5px;color:var(--text);opacity:0;transform:translateY(6px);
  transition:opacity .18s,transform .18s;pointer-events:none;z-index:90;box-shadow:0 12px 30px -12px rgba(0,0,0,.5)}
.toast.on{opacity:1;transform:none}

/* 首屏静态骨架（Preact 挂载前） */
.boot{min-height:60vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;
  color:var(--muted);font-size:12.5px}
.boot-brand{display:flex;align-items:baseline;gap:8px}
.boot-brand b{font-family:var(--mono);font-size:18px;color:var(--text)}
.boot-brand span{font-family:var(--mono);font-size:11px;color:var(--dim)}
.boot-foot{display:flex;gap:14px;margin-top:8px}


/* ── 操作台（写路径）──────────────────────────────────── */
.ops-form{display:flex;flex-wrap:wrap;align-items:flex-end;gap:10px}
.ops-form label{display:flex;flex-direction:column;gap:5px;font-size:11.5px;color:var(--muted);min-width:0}
.ops-form label.wide{flex:1 1 100%}
.ops-form input,.ops-form select,.ops-form textarea,.ops-editor{width:100%;background:var(--bg);color:var(--text);
  border:1px solid var(--line);border-radius:8px;padding:8px 10px;font:inherit;font-size:12.5px;line-height:1.55}
.ops-form input:focus,.ops-form select:focus,.ops-form textarea:focus,.ops-editor:focus{outline:none;border-color:var(--accent)}
.ops-form textarea,.ops-editor{resize:vertical}
.mono-area{font-family:var(--mono);font-size:11.5px;line-height:1.6;white-space:pre-wrap}
.ops-editor{margin-top:2px}
.ops-actions{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin-top:12px;padding-top:12px;border-top:1px solid var(--line)}
.ops-err{color:var(--bad);font-size:12px;line-height:1.6;word-break:break-word}
.ghost.primary{color:var(--accent);border-color:var(--accent);background:var(--accent-soft)}
.ghost:disabled{opacity:.5;cursor:not-allowed}
.ops-cell{max-width:320px;white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:1.55;color:var(--text-2)}
.ops-cell.ok{color:var(--ok)}.ops-cell.bad{color:var(--bad)}
.ops-preview{margin-top:12px}
.ops-approval{border:1px solid var(--line);border-radius:10px;padding:12px 14px;background:var(--surface-2)}
.ops-approval .toolbar{gap:8px}
.tbl tr.sel{background:var(--accent-soft)}

@media (max-width:960px){
  .app{grid-template-columns:1fr}
  .side{position:static;height:auto;flex-direction:row;align-items:center;gap:8px;padding:10px 14px;
    border-right:0;border-bottom:1px solid var(--line);overflow-x:auto}
  .side .ws,.side .foot,.side .spacer,.brand-text span{display:none}
  .brand{padding:0 6px 0 0}
  .nav{flex-direction:row;gap:2px}
  .nav a{white-space:nowrap;padding:7px 10px}
  .top{padding:12px 16px;flex-wrap:wrap}
  .search{min-width:0;flex:1}
  .wrap{padding:16px}
  .grid-2{grid-template-columns:1fr}
  .stats>div{padding:0 12px}
}
/* 在线闭环详情 / 证据页签 / 回链 */
.evidence-tabs{margin-bottom:2px}
.loop-stage{border-top:1px solid var(--line);padding:10px 0}
.loop-stage:first-of-type{border-top:0;padding-top:0}
.loop-evidence{margin-top:8px;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--surface-2)}
.evidence-fails{margin:4px 0 0;padding-left:18px;font-size:12px}
.evidence-fails li{margin:2px 0}
a.chip{text-decoration:none}
/* 基准跑分：榜里不折行的读数（窄屏让表格横向滚动，不把 label 拆行） */
.nowrap{white-space:nowrap}
/* 数据集：逐行结果卡里的任务/输出块复用 taskbox/block；标注按钮沿用 chip 的按下态 */
.ops-approval .taskbox{margin-top:10px}
.ops-approval .block{margin-top:10px}
.ops-approval .ops-form{margin-top:10px}
.ops-approval .ops-form .chips{margin-top:2px}
`;
