/**
 * 看板样式。
 *
 * 与 `page.ts` 同样的两条纪律：**零外链**（没有 CDN/字体/图标库 —— 内网与断网环境下
 * 外链要么拖慢首屏要么整页空白）、**数据只走 textContent**。
 *
 * 视觉上的取舍：
 *
 * - **暗色为默认**。这东西通常开在第二块屏上、旁边是终端；亮色留给白天/投影场景
 *   （左下角可切，存 localStorage）。
 * - **颜色只表达状态**：绿=通过/采纳，黄=可疑/部分，红=失败/被门拦。装饰性颜色
 *   一律中性灰 —— 一眼扫过去时，有颜色的地方就是需要看的地方。
 * - **数字用等宽 + tabular-nums**：成本、token、通过率要能竖着对齐比大小，
 *   比例字体做不到这件事。
 * - **不靠阴影堆层次**。层次用 1px 边框 + 背景差分，密度才上得去（一屏放得下
 *   12 条用例、6 个指标，而不用滚动）。
 */
export const BOARD_STYLE = `
:root{
  --bg:#0a0d13; --panel:#111722; --panel2:#151c29; --line:#1f2836; --line2:#2a3547;
  --text:#e7ecf5; --muted:#8a97ad; --dim:#5f6c82;
  --accent:#6ea8fe; --accent-soft:#1d2c46; --ok:#3fc98a; --warn:#e3b341; --bad:#f2696f;
  --ok-soft:#12291f; --warn-soft:#2b2413; --bad-soft:#2c1618;
  --mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;
  --radius:10px;
}
body.light{
  --bg:#f5f7fb; --panel:#ffffff; --panel2:#f3f5fa; --line:#e3e8f0; --line2:#cfd7e5;
  --text:#111621; --muted:#586379; --dim:#8b96a9;
  --accent:#2563eb; --accent-soft:#e8f0ff; --ok:#0f9d63; --warn:#a86f16; --bad:#d33c43;
  --ok-soft:#e7f7ef; --warn-soft:#fdf5e3; --bad-soft:#fdecec;
}
*{box-sizing:border-box}
html,body{height:100%}
body{margin:0;background:var(--bg);color:var(--text);
  font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;
  -webkit-font-smoothing:antialiased}
a{color:var(--accent);text-decoration:none}
a:hover{text-decoration:underline}
code,.mono{font-family:var(--mono);font-size:12.5px}
.num{text-align:right;font-variant-numeric:tabular-nums;font-family:var(--mono);font-size:12.5px}

.app{display:grid;grid-template-columns:228px minmax(0,1fr);min-height:100vh}
.side{position:sticky;top:0;height:100vh;display:flex;flex-direction:column;gap:2px;
  background:var(--panel);border-right:1px solid var(--line);padding:18px 12px}
.brand{display:flex;align-items:center;gap:9px;padding:2px 8px 16px}
.brand .mark{width:15px;height:15px;border-radius:4px;background:linear-gradient(135deg,var(--accent),#8b7cf6)}
.brand b{font-size:15px;letter-spacing:.2px}
.brand span{font-size:11px;color:var(--dim);margin-left:auto}
.ws{margin:0 4px 14px;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--panel2)}
.ws .k{font-size:10px;letter-spacing:.08em;text-transform:uppercase;color:var(--dim)}
.ws .v{font-family:var(--mono);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.nav{display:flex;flex-direction:column;gap:2px}
.nav a{display:flex;align-items:center;gap:9px;padding:7px 10px;border-radius:8px;color:var(--muted);font-size:13.5px}
.nav a:hover{background:var(--panel2);color:var(--text);text-decoration:none}
.nav a[aria-current]{background:var(--accent-soft);color:var(--text);box-shadow:inset 2px 0 0 var(--accent)}
.nav a .ico{width:15px;text-align:center;font-size:12px;opacity:.8;font-family:var(--mono)}
.side .spacer{flex:1}
.side .foot{display:flex;flex-direction:column;gap:8px;padding:10px 4px 0;border-top:1px solid var(--line)}
.badge{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;color:var(--muted)}
.badge .dot{width:6px;height:6px;border-radius:50%;background:var(--ok)}
.badge .dot.stale{background:var(--warn)}
.ghost{background:transparent;border:1px solid var(--line2);color:var(--muted);border-radius:8px;
  padding:5px 9px;font-size:12px;cursor:pointer;font-family:inherit}
.ghost:hover{color:var(--text);border-color:var(--accent)}
.main{min-width:0;display:flex;flex-direction:column}
.top{display:flex;align-items:center;gap:14px;padding:15px 24px;border-bottom:1px solid var(--line);
  position:sticky;top:0;background:var(--bg);z-index:5}
.top h1{margin:0;font-size:17px;font-weight:600;letter-spacing:.2px}
.top .sub{font-size:12px;color:var(--muted);margin-top:1px}
.top .grow{flex:1}
.search{display:flex;align-items:center;gap:6px;background:var(--panel);border:1px solid var(--line);
  border-radius:9px;padding:5px 10px;min-width:230px}
.search input{background:transparent;border:0;outline:0;color:var(--text);font:inherit;font-size:13px;width:100%}
.search kbd{font-family:var(--mono);font-size:10px;color:var(--dim);border:1px solid var(--line2);border-radius:4px;padding:0 4px}
.wrap{padding:20px 24px 64px;display:flex;flex-direction:column;gap:16px;max-width:1400px}

.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(168px,1fr));gap:10px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);padding:12px 14px}
.card .k{font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:var(--dim)}
.card .v{font-size:21px;font-weight:600;margin-top:4px;font-family:var(--mono);letter-spacing:-.4px;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* 指纹这类定长 hash 不需要 21px 的字号：让它在同一行里放得下，比截断更有用 */
.card .v.hash{font-size:15px;letter-spacing:0;color:var(--muted)}
.card .v small{font-size:12px;color:var(--muted);font-weight:400;margin-left:5px}
.card .h{font-size:11.5px;color:var(--muted);margin-top:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.card.ok .v{color:var(--ok)} .card.warn .v{color:var(--warn)} .card.bad .v{color:var(--bad)}

.panel{background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);overflow:hidden}
.panel > header{display:flex;align-items:center;gap:10px;padding:11px 14px;border-bottom:1px solid var(--line)}
.panel > header h2{margin:0;font-size:13.5px;font-weight:600}
.panel > header .hint{font-size:11.5px;color:var(--dim)}
.panel > header .grow{flex:1}
.panel .body{padding:12px 14px}
.panel .body.flush{padding:0}

table.tbl{width:100%;border-collapse:collapse;font-size:13px}
.tbl th{text-align:left;font-weight:500;font-size:11px;letter-spacing:.05em;
  text-transform:uppercase;color:var(--dim);background:var(--panel);padding:8px 14px;border-bottom:1px solid var(--line);white-space:nowrap}
.tbl td{padding:9px 14px;border-bottom:1px solid var(--line);vertical-align:middle}
.tbl tbody tr:hover{background:var(--panel2)}
.tbl tbody tr:last-child td{border-bottom:0}
.tbl tr.click{cursor:pointer}
.tbl .muted{color:var(--muted)}
.tbl .name{font-family:var(--mono);font-size:12.5px}

.pill{display:inline-flex;align-items:center;gap:5px;border-radius:999px;padding:1px 8px;
  font-size:11.5px;border:1px solid var(--line2);color:var(--muted);white-space:nowrap}
.pill.ok{color:var(--ok);border-color:var(--ok);background:var(--ok-soft)}
.pill.bad{color:var(--bad);border-color:var(--bad);background:var(--bad-soft)}
.pill.warn{color:var(--warn);border-color:var(--warn);background:var(--warn-soft)}
.pill.accent{color:var(--accent);border-color:var(--accent);background:var(--accent-soft)}

.bar{height:5px;border-radius:3px;background:var(--line);overflow:hidden;min-width:56px}
.bar > i{display:block;height:100%;background:var(--ok)}
.bar.bad > i{background:var(--bad)} .bar.warn > i{background:var(--warn)}

.chips{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.chip{font-size:12px;padding:3px 10px;border-radius:999px;border:1px solid var(--line2);color:var(--muted);cursor:pointer;background:transparent;font-family:inherit}
.chip[aria-pressed]{color:var(--text);border-color:var(--accent);background:var(--accent-soft)}

.empty{padding:34px 16px;text-align:center;color:var(--muted)}
.empty .big{font-size:14px;color:var(--text);margin-bottom:6px}
.empty code{display:inline-block;margin-top:8px;background:var(--panel2);border:1px solid var(--line);border-radius:6px;padding:4px 8px;color:var(--text)}

.kv{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:0 22px}
.kv > div{display:grid;grid-template-columns:104px minmax(0,1fr);gap:10px;padding:6px 0;
  border-bottom:1px dashed var(--line);align-items:start}
.kv .k{color:var(--muted);font-size:12.5px;white-space:nowrap}
.kv .v{font-family:var(--mono);font-size:12px;word-break:break-word;line-height:1.45}
.block{margin-top:10px;padding:9px 11px;border-left:2px solid var(--line2);background:var(--panel2);
  border-radius:0 6px 6px 0;font-size:12.5px;white-space:pre-wrap;word-break:break-word}
.block b{display:block;font-size:11px;letter-spacing:.05em;text-transform:uppercase;color:var(--dim);margin-bottom:3px}

pre.diff{margin:0;background:var(--panel2);border:1px solid var(--line);border-radius:8px;padding:10px 12px;
  overflow:auto;max-height:340px;font-family:var(--mono);font-size:12px;line-height:1.5;white-space:pre-wrap;word-break:break-word}
pre.diff .add{color:var(--ok)} pre.diff .del{color:var(--bad)} pre.diff .ctx{color:var(--muted)}
pre.raw{margin:0;background:var(--panel2);border:1px solid var(--line);border-radius:8px;padding:10px 12px;
  overflow:auto;max-height:420px;font-family:var(--mono);font-size:11.5px;line-height:1.5}

.spark{display:block;width:100%;height:124px}
.spark .grid{stroke:var(--line);stroke-width:1}
.spark .area{fill:var(--accent-soft)}
.spark .line{fill:none;stroke:var(--accent);stroke-width:1.6;stroke-linejoin:round}
.spark .pt{fill:var(--panel);stroke:var(--accent);stroke-width:1.4}
.spark .pt.bad{stroke:var(--bad)} .spark .pt.ok{stroke:var(--ok)}
.spark text{fill:var(--dim);font-size:9.5px;font-family:var(--mono)}

.skeleton{height:12px;border-radius:6px;background:linear-gradient(90deg,var(--panel2),var(--line),var(--panel2));
  background-size:200% 100%;animation:sk 1.2s ease-in-out infinite}
@keyframes sk{0%{background-position:200% 0}100%{background-position:-200% 0}}

.toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.toolbar .grow{flex:1}

.detail-head{display:flex;flex-wrap:wrap;align-items:flex-start;gap:14px}
.detail-head .t{font-family:var(--mono);font-size:15px}
.detail-head .meta{font-size:12px;color:var(--muted);margin-top:3px}
.fail-list{margin:6px 0 0;padding-left:18px;color:var(--bad);font-size:12.5px}
.fail-list li{margin:2px 0}
.taskbox{margin-top:8px;padding:9px 11px;border-left:2px solid var(--line2);background:var(--panel2);
  color:var(--muted);font-size:12.5px;white-space:pre-wrap;border-radius:0 6px 6px 0}

.palette{position:fixed;inset:0;background:rgba(4,7,12,.6);display:none;align-items:flex-start;justify-content:center;z-index:50;padding-top:12vh}
body.light .palette{background:rgba(20,26,38,.35)}
.palette.on{display:flex}
.palette .box{width:min(560px,92vw);background:var(--panel);border:1px solid var(--line2);border-radius:12px;overflow:hidden;box-shadow:0 20px 60px rgba(0,0,0,.45)}
.palette input{width:100%;border:0;outline:0;background:transparent;color:var(--text);font:inherit;padding:14px 16px;border-bottom:1px solid var(--line)}
.palette ul{list-style:none;margin:0;padding:6px;max-height:46vh;overflow:auto}
.palette li{padding:8px 10px;border-radius:7px;display:flex;gap:10px;align-items:center;cursor:pointer;font-size:13px}
.palette li[aria-selected]{background:var(--accent-soft)}
.palette li small{margin-left:auto;color:var(--dim);font-family:var(--mono);font-size:11px}

.toast{position:fixed;right:20px;bottom:20px;background:var(--panel);border:1px solid var(--line2);
  border-radius:9px;padding:9px 14px;font-size:12.5px;opacity:0;transform:translateY(6px);transition:.18s;pointer-events:none;z-index:60}
.toast.on{opacity:1;transform:none}

.auth{max-width:420px;margin:12vh auto;padding:24px;background:var(--panel);border:1px solid var(--line);border-radius:12px}
.auth h2{margin:0 0 6px;font-size:16px}
.auth p{margin:0 0 14px;color:var(--muted);font-size:13px}
.auth input{width:100%;padding:9px 11px;border-radius:8px;border:1px solid var(--line2);background:var(--panel2);color:var(--text);font:inherit;margin-bottom:10px}
.auth button{width:100%;padding:9px;border-radius:8px;border:0;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer}

@media (max-width:860px){
  .app{grid-template-columns:1fr}
  .side{position:static;height:auto;flex-direction:row;align-items:center;overflow-x:auto;padding:10px}
  .side .ws,.side .foot{display:none}
  .nav{flex-direction:row}
  .wrap{padding:14px}
  .top{padding:12px 14px}
  .search{min-width:0}
}
`;
