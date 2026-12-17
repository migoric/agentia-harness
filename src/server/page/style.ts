/**
 * 看板样式（dark 为默认，light 可切）。
 *
 * 视觉口径：「工程台账 / 印刷仪表」——暖灰纸墨 + 单一朱砂强调色，
 * 细线分隔、直角小圆角、衬线标题 + 等宽读数。零外链、零渐变光晕、
 * 零毛玻璃；颜色语义只表达状态，数字用等宽 + tabular-nums。
 */
export const BOARD_STYLE = `
:root{
  --bg:#101110; --surface:#161715; --surface-2:#1c1d1a; --surface-3:#232420;
  --line:#2a2b26; --line2:#3d3e37; --text:#efede6; --text-2:#cbc8bd; --muted:#9a978c; --dim:#6f6d64;
  --accent:#e28a5f; --accent-soft:rgba(226,138,95,.12); --accent-line:rgba(226,138,95,.36); --accent-ink:#1a120c;
  --ok:#7fb98a; --warn:#d6a756; --bad:#e07a76;
  --ok-soft:rgba(127,185,138,.10); --ok-line:rgba(127,185,138,.28);
  --warn-soft:rgba(214,167,86,.10); --warn-line:rgba(214,167,86,.30);
  --bad-soft:rgba(224,122,118,.10); --bad-line:rgba(224,122,118,.30);
  --hover:rgba(239,237,230,.035); --sel:rgba(226,138,95,.18);
  --code-bg:#121310; --chart:#8aa9c4;
  --check:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='M3 8.5l3.2 3.2L13 4.8' fill='none' stroke='%231a120c' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
  --mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;
  --sans:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;
  --serif:"Iowan Old Style","Palatino Linotype","Noto Serif SC","Songti SC",Georgia,"Times New Roman",serif;
  --radius:4px; --radius-sm:3px;
}
body.light{
  --bg:#f4f1e9; --surface:#fbfaf5; --surface-2:#f1eee4; --surface-3:#e8e4d8;
  --line:#ddd8ca; --line2:#c9c2b0; --text:#1e1c18; --text-2:#3c3830; --muted:#676156; --dim:#8f887a;
  --accent:#a84f2b; --accent-soft:rgba(168,79,43,.09); --accent-line:rgba(168,79,43,.30); --accent-ink:#fffaf4;
  --ok:#357a54; --warn:#8a6218; --bad:#b23c3c;
  --ok-soft:rgba(53,122,84,.09); --ok-line:rgba(53,122,84,.28);
  --warn-soft:rgba(138,98,24,.09); --warn-line:rgba(138,98,24,.28);
  --bad-soft:rgba(178,60,60,.08); --bad-line:rgba(178,60,60,.28);
  --hover:rgba(30,28,24,.035); --sel:rgba(168,79,43,.14);
  --code-bg:#f3f0e6; --chart:#41688c;
  --check:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='M3 8.5l3.2 3.2L13 4.8' fill='none' stroke='%23fffaf4' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
}
*{box-sizing:border-box}
html,body{height:100%}
html{scrollbar-color:var(--line2) transparent}
body{margin:0;background:var(--bg);color:var(--text);accent-color:var(--accent);
  font:13.5px/1.6 var(--sans);-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
::selection{background:var(--sel)}
a{color:var(--accent);text-decoration:none}
a:hover{color:var(--text)}
code,.mono{font-family:var(--mono);font-size:11.5px}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:2px}
.icon{flex:none;display:block}

/* ── 框架 ─────────────────────────────────────────────── */
.app{display:grid;grid-template-columns:232px minmax(0,1fr);min-height:100vh}
.side{position:sticky;top:0;height:100vh;display:flex;flex-direction:column;gap:2px;
  padding:20px 14px 14px;border-right:1px solid var(--line);background:var(--surface);z-index:30}
.brand{display:flex;align-items:center;gap:10px;padding:0 6px 20px}
.logo{width:26px;height:26px;border-radius:3px;display:flex;flex-direction:column;justify-content:center;
  gap:3px;padding:0 6px;background:transparent;border:1.5px solid var(--text)}
.logo span{display:block;height:1.5px;border-radius:0;background:var(--accent)}
.logo span:nth-child(1){width:100%}.logo span:nth-child(2){width:72%}.logo span:nth-child(3){width:46%}
.brand-text{display:flex;align-items:baseline;gap:7px}
.brand-text b{font-family:var(--serif);font-size:17px;font-weight:600;letter-spacing:-.1px}
.brand-text span{font-family:var(--mono);font-size:9.5px;letter-spacing:.09em;color:var(--dim)}
.ws{margin:0 2px 16px;padding:8px 10px;border:1px solid var(--line);border-radius:3px;background:transparent}
.ws .k{font-size:10px;letter-spacing:.05em;color:var(--dim);margin-bottom:1px;font-family:var(--mono)}
.ws .v{font-family:var(--mono);font-size:11.5px;color:var(--text-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.nav{display:flex;flex-direction:column;gap:1px}
.nav a{position:relative;display:flex;align-items:center;gap:10px;padding:8px 10px 8px 11px;border-radius:3px;
  color:var(--muted);font-size:12.5px;font-weight:450;transition:background .12s,color .12s}
.nav a .icon{opacity:.72}
.nav a:hover{background:var(--hover);color:var(--text)}
.nav a[aria-current]{background:var(--surface-2);color:var(--text);font-weight:550}
.nav a[aria-current]::before{content:"";position:absolute;left:0;top:8px;bottom:8px;width:2px;background:var(--accent)}
.nav a[aria-current] .icon{color:var(--accent);opacity:1}
.side .spacer{flex:1}
.side .foot{display:flex;flex-direction:column;gap:5px;padding:12px 4px 0;border-top:1px solid var(--line)}
.badge{display:flex;align-items:center;gap:6px;font-size:11px;line-height:1.45;color:var(--muted);font-family:var(--mono);
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.badge.dim{color:var(--dim);font-size:10.5px}
.badge .dot{width:5px;height:5px;border-radius:1px;background:var(--ok);flex:none}

.main{min-width:0;display:flex;flex-direction:column}
.top{position:sticky;top:0;z-index:20;display:flex;align-items:center;gap:10px;padding:15px 32px;
  border-bottom:1px solid var(--line);background:var(--bg)}
.top-title h1{margin:0;font-family:var(--serif);font-size:22px;font-weight:600;letter-spacing:-.1px;line-height:1.22}
.top .sub{font-size:11.5px;color:var(--dim);margin-top:2px}
.top .grow{flex:1}
.search{display:flex;align-items:center;gap:8px;background:var(--surface);border:1px solid var(--line);
  border-radius:3px;padding:6px 10px;min-width:260px;color:var(--dim);transition:border-color .12s}
.search:focus-within{border-color:var(--accent)}
.search input{background:transparent;border:0;outline:0;color:var(--text);font:inherit;font-size:12.5px;width:100%}
.search input::placeholder{color:var(--dim)}
.search kbd{font-family:var(--mono);font-size:9.5px;color:var(--dim);border:1px solid var(--line2);
  border-radius:2px;padding:1px 4px;background:transparent}
.icon-btn{width:34px;height:34px;display:inline-flex;align-items:center;justify-content:center;
  background:var(--surface);border:1px solid var(--line);border-radius:3px;color:var(--muted);cursor:pointer;
  transition:color .12s,border-color .12s,background .12s}
.icon-btn:hover{color:var(--text);border-color:var(--line2);background:var(--surface-2)}
.wrap{padding:26px 32px 72px;display:flex;flex-direction:column;gap:18px;width:100%;max-width:1440px}

/* ── 按钮 / 标签 ──────────────────────────────────────── */
.ghost{display:inline-flex;align-items:center;gap:6px;background:transparent;border:1px solid var(--line);
  color:var(--text-2);border-radius:3px;padding:5px 10px;font-size:12px;font-family:inherit;cursor:pointer;
  transition:color .12s,border-color .12s,background .12s}
.ghost:hover{color:var(--text);border-color:var(--line2);background:var(--surface-2)}
.chips{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.chip{display:inline-flex;align-items:center;gap:5px;font-size:12px;padding:4px 9px;border-radius:3px;
  border:1px solid var(--line);color:var(--muted);cursor:pointer;background:transparent;font-family:inherit;
  transition:color .12s,border-color .12s,background .12s}
.chip:hover{color:var(--text);border-color:var(--line2);background:var(--hover)}
.chip[aria-pressed="true"]{color:var(--accent);border-color:var(--accent-line);background:var(--accent-soft);font-weight:550}
.chip.active-filter{color:var(--accent);border-color:var(--accent-line)}
.chips .sep{color:var(--dim);margin:0 2px}
.mono-chip{font-family:var(--mono);font-size:11.5px}
.pill{display:inline-flex;align-items:center;gap:4px;border-radius:3px;padding:0 6px;
  font-size:10.5px;font-family:var(--mono);line-height:17px;border:1px solid var(--line);
  background:transparent;color:var(--muted);white-space:nowrap;letter-spacing:.01em}
.pill.ok{color:var(--ok);border-color:var(--ok-line);background:var(--ok-soft)}
.pill.bad{color:var(--bad);border-color:var(--bad-line);background:var(--bad-soft)}
.pill.warn{color:var(--warn);border-color:var(--warn-line);background:var(--warn-soft)}
.pill.accent{color:var(--accent);border-color:var(--accent-line);background:var(--accent-soft)}
.bar{height:4px;border-radius:1px;background:var(--surface-3);overflow:hidden;min-width:48px}
.bar > i{display:block;height:100%;border-radius:1px;background:var(--ok);transition:width .25s}
.bar.bad > i{background:var(--bad)} .bar.warn > i{background:var(--warn)}
.hint{font-size:11.5px;color:var(--dim)}
.muted{color:var(--muted)}
.row-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}
.mt8{margin-top:8px}.mt10{margin-top:10px}

/* ── 读数卡（连成一条读数栅格，不浮起）────────────────── */
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(165px,1fr));gap:1px;background:var(--line);
  border:1px solid var(--line);border-radius:4px;overflow:hidden}
.card{background:var(--surface);padding:13px 16px;min-width:0}
.card .k{font-size:10.5px;letter-spacing:.03em;color:var(--muted);line-height:1.4}
.card .v{font-size:22px;font-weight:550;margin-top:5px;font-family:var(--mono);
  font-variant-numeric:tabular-nums;letter-spacing:-.4px;line-height:1.18;color:var(--text);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.card .v.hash{font-size:12.5px;letter-spacing:0;font-weight:500;color:var(--text-2)}
.card .v.plain{font-family:var(--sans)}
.card .h{font-size:10.5px;color:var(--dim);margin-top:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.card.ok .v{color:var(--ok)} .card.warn .v{color:var(--warn)} .card.bad .v{color:var(--bad)}

/* ── 面板 ─────────────────────────────────────────────── */
.panel{background:var(--surface);border:1px solid var(--line);border-radius:4px;overflow:hidden}
.panel-head{display:flex;align-items:center;gap:10px;padding:11px 16px;border-bottom:1px solid var(--line);min-height:44px}
.panel-title{display:flex;align-items:center;gap:8px;min-width:0}
.panel-head h2{margin:0;font-size:12.5px;font-weight:600;letter-spacing:.01em;white-space:nowrap}
.panel-head h2::before{content:"";display:inline-block;width:3px;height:11px;background:var(--accent);
  margin-right:8px;vertical-align:-1px}
.panel-head .hint{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.panel-head .grow{flex:1}
.panel-body{padding:16px}
.panel-body.flush{padding:0}
.grid-2{display:grid;grid-template-columns:repeat(auto-fit,minmax(380px,1fr));gap:16px}
.stack{display:flex;flex-direction:column;gap:14px}
/* 下一步：标签列固定 + 说明占满 + 按钮右对齐（一行一项，不折行抢基线） */
.steps{display:flex;flex-direction:column}
.step{display:grid;grid-template-columns:76px minmax(0,1fr) auto;align-items:center;gap:12px;
  padding:9px 0;border-top:1px solid var(--line)}
.step:first-child{border-top:0;padding-top:0}
.step:last-child{padding-bottom:0}
.step-k{display:flex;justify-content:flex-start;min-width:0}
.step-t{font-size:12.5px;color:var(--text-2);line-height:1.55;min-width:0}
.step-a{justify-self:end;white-space:nowrap}
.toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
.toolbar .grow{flex:1}
.detail-head{display:flex;flex-wrap:wrap;align-items:flex-start;gap:10px;padding-top:2px}
.detail-title{min-width:0}
.detail-title .t{font-family:var(--mono);font-size:15px;font-weight:600;line-height:1.4;word-break:break-all}
.detail-title .meta{font-size:12px;color:var(--dim);margin-top:4px}
.detail-head .grow{flex:1}

/* 一行读数 */
.stats{display:flex;flex-wrap:wrap;margin-top:12px;padding-top:12px;border-top:1px solid var(--line)}
.stats > div{display:flex;align-items:baseline;gap:6px;padding:0 18px;border-left:1px solid var(--line)}
.stats > div:first-child{padding-left:0;border-left:0}
.stats .k{font-size:11px;color:var(--dim)}
.stats .v{font-family:var(--mono);font-size:12.5px;font-variant-numeric:tabular-nums;color:var(--text-2)}
.stats .v.ok{color:var(--ok)} .stats .v.bad{color:var(--bad)}

/* ── 表格 ─────────────────────────────────────────────── */
.table-wrap{overflow-x:auto}
table.tbl{width:100%;border-collapse:collapse;font-size:12.5px}
.tbl th{text-align:left;font-weight:500;font-size:10.5px;letter-spacing:.03em;color:var(--dim);background:transparent;
  padding:9px 16px;border-bottom:1px solid var(--line2);white-space:nowrap}
.tbl th.num{text-align:right}
.tbl td{padding:9px 16px;border-bottom:1px solid var(--line);vertical-align:middle}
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
.taskbox{margin-top:10px;padding:10px 12px;border-left:2px solid var(--line2);border-radius:0 3px 3px 0;
  background:var(--surface-2);color:var(--text-2);font-size:12px;line-height:1.6;white-space:pre-wrap;
  word-break:break-word;overflow-wrap:anywhere}
.taskbox .cap{color:var(--dim);font-size:10.5px;letter-spacing:.03em;margin-bottom:4px;font-family:var(--mono)}
.pre-wrap{white-space:pre-wrap;word-break:break-word}
.fail-list{margin:8px 0 0;padding-left:18px;color:var(--bad);font-size:12px}
.fail-list li{margin:3px 0}
.tid{font-size:10.5px;color:var(--accent);background:var(--accent-soft);border:1px solid var(--accent-line);
  padding:1px 5px;border-radius:3px;font-family:var(--mono)}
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
.block{margin-top:12px;padding:11px 14px;border-left:2px solid var(--accent);border-radius:0 3px 3px 0;
  background:var(--surface-2);font-size:12.5px;line-height:1.6}
.block b{display:block;font-size:10.5px;color:var(--dim);font-weight:500;letter-spacing:.03em;margin-bottom:3px;
  font-family:var(--mono)}
.diff-wrap .chips{margin-bottom:8px}
pre.diff{margin:0;background:var(--code-bg);border:1px solid var(--line);border-radius:3px;padding:11px 13px;
  overflow:auto;max-height:360px;font-family:var(--mono);font-size:11.5px;line-height:1.6;
  white-space:pre-wrap;word-break:break-word}
pre.diff .add{color:var(--ok)} pre.diff .del{color:var(--bad)} pre.diff .ctx{color:var(--dim)}
pre.raw{margin:12px 0 0;background:var(--code-bg);border:1px solid var(--line);border-radius:3px;
  padding:12px 14px;overflow:auto;max-height:420px;font-family:var(--mono);font-size:11px;line-height:1.6}
.ledger-diff{margin-top:12px}
.ledger-diff summary{cursor:pointer;color:var(--accent);font-size:12px;margin-bottom:10px;user-select:none}

/* ── 空状态 / 加载 / 错误 ─────────────────────────────── */
.empty{padding:46px 16px;text-align:center;color:var(--dim);font-size:12.5px}
.empty .big{font-size:13px;color:var(--text-2);margin-bottom:4px;font-weight:550}
.empty .ghost{margin-top:12px}
.invalid-list{margin:0;padding-left:18px;line-height:1.9}
.skeleton-stack{display:flex;flex-direction:column;gap:14px}
.skeleton>div,.block-skeleton{background:var(--surface);border:1px solid var(--line);border-radius:4px;
  animation:pulse 1.4s ease-in-out infinite}
.cards-skeleton{display:grid;grid-template-columns:repeat(auto-fit,minmax(165px,1fr));gap:1px;background:var(--line);
  border:1px solid var(--line);border-radius:4px;overflow:hidden}
.cards-skeleton>div{height:88px;border:0;border-radius:0}
.block-skeleton{height:200px}.block-skeleton.short{height:120px}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.55}}
.error-box{padding:20px 22px}
.error-title{display:flex;align-items:center;gap:8px;color:var(--bad);font-weight:600;font-size:13px}
.icon-dot{width:6px;height:6px;border-radius:1px;background:var(--bad)}
.error-box p{margin:8px 0 0;font-size:12.5px;color:var(--text-2)}
.auth{max-width:400px;margin:10vh auto;padding:26px;background:var(--surface);border:1px solid var(--line);
  border-radius:6px;box-shadow:0 20px 50px -24px rgba(0,0,0,.45)}
.auth h2{margin:0 0 6px;font-family:var(--serif);font-size:19px;font-weight:600}
.auth p{margin:0 0 16px;color:var(--dim);font-size:12.5px;line-height:1.65}
.auth input{width:100%;padding:9px 11px;border-radius:3px;border:1px solid var(--line2);
  background:var(--bg);color:var(--text);font:inherit;font-size:13px;margin-bottom:10px}
.auth input:focus{outline:none;border-color:var(--accent)}
.auth button{width:100%;padding:10px;border-radius:3px;border:0;background:var(--accent);
  color:var(--accent-ink);font:inherit;font-size:13px;font-weight:600;cursor:pointer}
.auth button:hover{filter:brightness(1.06)}

/* ── 走势图 / 选择器 / 运行面板 ───────────────────────── */
.spark-wrap{position:relative}
.spark{display:block;width:100%;height:190px}
.spark.missing{display:flex;align-items:center;justify-content:center;height:120px;
  border:1px dashed var(--line2);border-radius:3px;color:var(--dim);font-size:12px}
.run-head{cursor:pointer}
.run-name{font-family:var(--mono);font-size:13px;font-weight:600;color:var(--text);word-break:break-all}
.run-head:hover .run-name{color:var(--accent)}
.run-head .meta{font-size:11.5px;color:var(--dim);margin-top:4px}
.picker{display:flex;align-items:center;gap:8px}
.select{background:var(--surface);color:var(--text);font-size:12px;padding:6px 10px;border-radius:3px;
  min-width:230px;max-width:340px;border:1px solid var(--line);font-family:var(--mono)}
.select:hover{border-color:var(--line2)}

/* ── 覆盖层 ───────────────────────────────────────────── */
.palette{position:fixed;inset:0;z-index:80;display:flex;align-items:flex-start;justify-content:center;
  padding-top:12vh;background:rgba(8,8,7,.68);backdrop-filter:blur(2px);-webkit-backdrop-filter:blur(2px)}
body.light .palette{background:rgba(30,28,24,.28)}
.palette-box{width:min(560px,92vw);background:var(--surface);border:1px solid var(--line2);border-radius:6px;
  overflow:hidden;box-shadow:0 24px 60px -18px rgba(0,0,0,.5)}
.palette-input{display:flex;align-items:center;gap:10px;padding:13px 16px;border-bottom:1px solid var(--line);
  color:var(--dim)}
.palette-input input{flex:1;border:0;outline:0;background:transparent;color:var(--text);font:inherit;font-size:14px}
.palette ul{list-style:none;margin:0;padding:6px;max-height:46vh;overflow:auto}
.palette li{display:flex;align-items:center;gap:8px;padding:8px 11px;border-radius:3px;cursor:pointer;font-size:12.5px}
.palette li[aria-selected="true"]{background:var(--accent-soft);color:var(--text)}
.palette li small{margin-left:auto;color:var(--dim);font-family:var(--mono);font-size:10.5px}
.palette .palette-empty{color:var(--dim);cursor:default;justify-content:center}
.toast{position:fixed;right:22px;bottom:22px;background:var(--surface-2);border:1px solid var(--line2);
  border-radius:3px;padding:9px 14px;font-size:12.5px;color:var(--text);opacity:0;transform:translateY(6px);
  transition:opacity .18s,transform .18s;pointer-events:none;z-index:90;box-shadow:0 12px 30px -14px rgba(0,0,0,.45)}
.toast.on{opacity:1;transform:none}

/* 首屏静态骨架（Preact 挂载前） */
.boot{min-height:60vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;
  color:var(--muted);font-size:12.5px}
.boot-brand{display:flex;align-items:baseline;gap:8px}
.boot-brand b{font-family:var(--serif);font-size:19px;color:var(--text)}
.boot-brand span{font-family:var(--mono);font-size:10.5px;letter-spacing:.09em;color:var(--dim)}
.boot-foot{display:flex;gap:14px;margin-top:8px}

/* ── 操作台（写路径）──────────────────────────────────── */
.ops-form{display:flex;flex-wrap:wrap;align-items:flex-end;gap:10px}
.ops-form label{display:flex;flex-direction:column;gap:5px;font-size:11.5px;color:var(--muted);min-width:0}
.ops-form label.wide{flex:1 1 100%}
.ops-form input,.ops-form select,.ops-form textarea,.ops-editor{width:100%;background:var(--bg);color:var(--text);
  border:1px solid var(--line);border-radius:3px;padding:7px 9px;font:inherit;font-size:12.5px;line-height:1.55}
.ops-form input:focus,.ops-form select:focus,.ops-form textarea:focus,.ops-editor:focus{outline:none;border-color:var(--accent);
  box-shadow:0 0 0 1px var(--accent)}
.ops-form input[type="checkbox"],.chip input[type="checkbox"]{-webkit-appearance:none;appearance:none;
  width:13px;height:13px;min-width:13px;margin:0;padding:0;border:1px solid var(--line2);border-radius:2px;
  background:var(--bg);cursor:pointer;flex:none;vertical-align:-2px}
.ops-form input[type="checkbox"]:checked,.chip input[type="checkbox"]:checked{
  background:var(--accent) var(--check) center/9px 9px no-repeat;border-color:var(--accent)}
.ops-form input[type="checkbox"]:focus,.chip input[type="checkbox"]:focus{box-shadow:none;outline:2px solid var(--accent);outline-offset:2px}
.ops-form input[type="checkbox"]:disabled,.chip input[type="checkbox"]:disabled{opacity:.4;cursor:not-allowed}
.ops-form textarea,.ops-editor{resize:vertical}
.mono-area{font-family:var(--mono);font-size:11.5px;line-height:1.6;white-space:pre-wrap}
.ops-editor{margin-top:2px}
.ops-actions{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin-top:12px;padding-top:12px;border-top:1px solid var(--line)}
.ops-err{color:var(--bad);font-size:12px;line-height:1.6;word-break:break-word}
.ghost.primary{color:var(--accent);border-color:var(--accent);background:var(--accent-soft)}
.ghost.primary:hover{background:var(--accent);border-color:var(--accent);color:var(--accent-ink)}
.ghost:disabled{opacity:.45;cursor:not-allowed}
.ops-cell{max-width:320px;white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:1.55;color:var(--text-2)}
.ops-cell.ok{color:var(--ok)}.ops-cell.bad{color:var(--bad)}
.ops-preview{margin-top:12px}
.ops-approval{border:1px solid var(--line);border-radius:3px;padding:12px 14px;background:var(--surface-2)}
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
  .nav a[aria-current]::before{left:8px;right:8px;top:auto;bottom:0;width:auto;height:2px}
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
.loop-evidence{margin-top:8px;padding:8px 10px;border:1px solid var(--line);border-radius:3px;background:var(--surface-2)}
.evidence-fails{margin:4px 0 0;padding-left:18px;font-size:12px}
.evidence-fails li{margin:2px 0}
a.chip{text-decoration:none}
/* 基准跑分：榜里不折行的读数（窄屏让表格横向滚动，不把 label 拆行） */
.nowrap{white-space:nowrap}
/* 数据集：逐行结果卡里的任务/输出块复用 taskbox/block；标注按钮沿用 chip 的按下态 */
.ops-approval .taskbox{margin-top:10px}
.ops-approval .block{margin-top:10px}
@media (max-width:640px){
  .step{grid-template-columns:1fr;gap:6px;padding:10px 0}
  .step-a{justify-self:start}
}
.ops-approval .ops-form{margin-top:10px}
.ops-approval .ops-form .chips{margin-top:2px}
@media (prefers-reduced-motion: reduce){*{transition:none!important;animation:none!important}}
`;
