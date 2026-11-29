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
 *   一律中性灰 —— 一眼扫过去时，有颜色的地方就是需要看的地方。强调色只用于
 *   链接与聚焦环，饱和度压到「能认出来、不会先看到」的程度。
 * - **数字用等宽 + tabular-nums**：成本、token、通过率要能竖着对齐比大小，
 *   比例字体做不到这件事。
 * - **不靠阴影堆层次**。层次用 1px 边框 + 背景差分，密度才上得去（一屏放得下
 *   12 条用例、6 个指标，而不用滚动）。
 * - **没有渐变、没有胶囊、没有大写字母间距**。前两条是仪表盘模板的指纹；第三条
 *   对中文是硬伤：`text-transform:uppercase` 在中文上无效，`letter-spacing` 却会把
 *   「最新通过率」拉散成「最 新 通 过 率」，一眼看出是英文版式套了中文数据。
 * - **圆角只用在可点的东西上**（按钮、输入框）。面板、卡片、表格一律直角或 3px，
 *   因为这里的每一块都是"读数"，不是"卡片"。
 */
export const BOARD_STYLE = `
:root{
  --bg:#0f1012; --panel:#15161a; --panel2:#1a1c20; --line:#26282e; --line2:#3a3d45;
  --text:#e6e7ea; --muted:#9a9da5; --dim:#70747c;
  --accent:#8fa9c9; --accent-soft:#1f242c; --ok:#4ea36f; --warn:#c9973f; --bad:#d9636a;
  --ok-soft:#16251c; --warn-soft:#282116; --bad-soft:#2a191a;
  --mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;
  --radius:3px;
}
body.light{
  --bg:#fbfbf9; --panel:#ffffff; --panel2:#f4f4f0; --line:#e4e4de; --line2:#cfcfc7;
  --text:#1a1b1e; --muted:#5e6068; --dim:#8b8d94;
  --accent:#4a6382; --accent-soft:#eef0f4; --ok:#2f7d4f; --warn:#8a6a1f; --bad:#b03a41;
  --ok-soft:#eaf4ee; --warn-soft:#f7f1e2; --bad-soft:#f8ecec;
}
*{box-sizing:border-box}
html,body{height:100%}
body{margin:0;background:var(--bg);color:var(--text);
  font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;
  -webkit-font-smoothing:antialiased}
a{color:var(--accent);text-decoration:none}
a:hover{color:var(--text);text-decoration:underline;text-underline-offset:2px}
code,.mono{font-family:var(--mono);font-size:11.5px}
.num{text-align:right;font-variant-numeric:tabular-nums;font-family:var(--mono);font-size:11.5px}
:focus-visible{outline:1px solid var(--accent);outline-offset:2px}

/* ── 框架 ────────────────────────────────────────────────────── */
.app{display:grid;grid-template-columns:200px minmax(0,1fr);min-height:100vh}
.side{position:sticky;top:0;height:100vh;display:flex;flex-direction:column;
  padding:14px 10px 10px;border-right:1px solid var(--line);background:var(--bg)}
.brand{display:flex;align-items:baseline;gap:6px;padding:0 8px 14px}
.brand b{font-family:var(--mono);font-size:13px;font-weight:600;letter-spacing:0}
.brand span{font-size:10.5px;color:var(--dim);font-family:var(--mono)}
.ws{margin:0 2px 14px;padding:0 6px 10px;border-bottom:1px solid var(--line)}
.ws .k{font-size:10.5px;color:var(--dim)}
.ws .v{font-family:var(--mono);font-size:11.5px;color:var(--text);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-top:1px}
.nav{display:flex;flex-direction:column;gap:1px}
.nav a{display:block;padding:5px 8px;border-radius:var(--radius);color:var(--muted);font-size:12.5px}
.nav a:hover{background:var(--panel2);color:var(--text);text-decoration:none}
.nav a[aria-current]{background:var(--panel2);color:var(--text);box-shadow:inset 2px 0 0 var(--text)}
.side .spacer{flex:1}
.side .foot{display:flex;flex-direction:column;gap:6px;padding:10px 6px 0;border-top:1px solid var(--line)}
.badge{display:flex;align-items:center;gap:5px;font-size:11px;color:var(--dim);
  font-family:var(--mono);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.badge .dot{width:5px;height:5px;border-radius:50%;background:var(--ok);flex:none}
.badge .dot.stale{background:var(--warn)}
.ghost{background:transparent;border:1px solid var(--line2);color:var(--muted);
  border-radius:var(--radius);padding:4px 9px;font-size:11.5px;cursor:pointer;font-family:inherit}
.ghost:hover{color:var(--text);border-color:var(--dim)}
/* 原生 select 在暗色下会自带一块浅色底，和周围的输入框不是一套 */
select.ghost{background:var(--bg);color:var(--text);font-size:11.5px;padding:3px 6px}

.main{min-width:0;display:flex;flex-direction:column}
.top{display:flex;align-items:center;gap:10px;padding:11px 18px;border-bottom:1px solid var(--line)}
.top h1{margin:0;font-size:13.5px;font-weight:600;letter-spacing:0}
.top .sub{font-size:11px;color:var(--dim);margin-top:1px}
.top .grow{flex:1}
.search{display:flex;align-items:center;gap:6px;background:var(--bg);border:1px solid var(--line);
  border-radius:var(--radius);padding:3px 7px;min-width:220px}
.search input{background:transparent;border:0;outline:0;color:var(--text);font:inherit;font-size:12px;width:100%}
.search kbd{font-family:var(--mono);font-size:10px;color:var(--dim);
  border:1px solid var(--line);border-radius:2px;padding:0 3px}
.wrap{padding:14px 18px 56px;display:flex;flex-direction:column;gap:12px;max-width:1560px}

/* ── 读数轨：一排指标，用竖线分隔，不切成六张卡 ──────────────── */
.cards{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(0,1fr);
  border:1px solid var(--line);border-radius:var(--radius);background:var(--panel)}
.card{padding:9px 12px;min-width:0;border-left:1px solid var(--line)}
.card:first-child{border-left:0}
.card .k{font-size:10.5px;color:var(--dim);line-height:1.4}
.card .v{font-size:17px;font-weight:500;margin-top:2px;font-family:var(--mono);
  font-variant-numeric:tabular-nums;letter-spacing:-.2px;line-height:1.25;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.card .v.hash{font-size:12px;letter-spacing:0;color:var(--muted)}
.card .h{font-size:10.5px;color:var(--dim);margin-top:2px;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.card.ok .v{color:var(--ok)} .card.warn .v{color:var(--warn)} .card.bad .v{color:var(--bad)}

/* ── 面板 ────────────────────────────────────────────────────── */
.panel{background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);overflow:hidden}
.panel > header{display:flex;align-items:center;gap:8px;padding:8px 12px;border-bottom:1px solid var(--line)}
.panel > header h2{margin:0;font-size:12px;font-weight:600}
.panel > header .hint{font-size:10.5px;color:var(--dim)}
.panel > header .grow{flex:1}
.panel .body{padding:11px 12px}
.panel .body.flush{padding:0}
.hint{font-size:10.5px;color:var(--dim)}

/* 一行读数（图下方的起点 / 现在 / 变化 / 代价），比四个独立药丸更像一句话 */
.stats{display:flex;flex-wrap:wrap;margin-top:9px;padding-top:8px;border-top:1px solid var(--line)}
.stats > div{display:flex;align-items:baseline;gap:5px;padding:0 14px;border-left:1px solid var(--line)}
.stats > div:first-child{padding-left:0;border-left:0}
.stats .k{font-size:10.5px;color:var(--dim)}
.stats .v{font-family:var(--mono);font-size:11.5px;font-variant-numeric:tabular-nums}
.stats .v.ok{color:var(--ok)} .stats .v.bad{color:var(--bad)}

/* ── 表格 ────────────────────────────────────────────────────── */
table.tbl{width:100%;border-collapse:collapse;font-size:12px}
.tbl th{text-align:left;font-weight:500;font-size:10.5px;color:var(--dim);
  background:var(--panel2);padding:6px 12px;border-bottom:1px solid var(--line);white-space:nowrap}
.tbl th.num{text-align:right}
.tbl td{padding:6px 12px;border-bottom:1px solid var(--line);vertical-align:middle}
.tbl tbody tr:hover{background:var(--panel2)}
.tbl tbody tr:last-child td{border-bottom:0}
.tbl tr.click{cursor:pointer}
.tbl .muted{color:var(--muted)}
.tbl .name{font-family:var(--mono);font-size:11.5px;color:var(--text)}
.tbl .ok{color:var(--ok)} .tbl .bad{color:var(--bad)} .tbl .warn{color:var(--warn)}
/* 标识类单元格（轮次 id、时间戳、文件名）不许折行：一旦某一列 class 有 spread，
   余量全被它吃掉，其余列会被压到 min-content，长 id 就会断成三四行 */
.tbl .nw{white-space:nowrap}
/* 数字与时间戳同理 —— 但「未知」这类中文占位也会在 min-content 下按字断开，
   所以按列类型统一禁折行，而不是逐个单元格去标 */
.tbl td.num{white-space:nowrap}
/* 对比表：用例名吃掉剩余宽度，A/B/变化 三列缩到内容宽 —— 否则四个等宽列里
   三个只放一个 40px 的标记，中间全是空白 */
.tbl.flip th:first-child{width:100%}
.tbl.flip td{white-space:nowrap}
/* 数字表：让**某一个文字列**吃掉剩余宽度，其余列缩到内容宽。
   不加这句时 auto 布局把余量均摊给每一列，短列之间会裂出几十像素的洞 ——
   一行数据被拉成散落的几段，读起来像没对齐。标在哪一列，洞就落在那一列里 */
.tbl .spread{width:100%}

/* 状态标记：方角、等宽、只染字色 —— 不做彩色药丸 */
.pill{display:inline-flex;align-items:center;gap:4px;border-radius:2px;padding:0 5px;
  font-size:10.5px;font-family:var(--mono);line-height:16px;
  border:1px solid var(--line2);color:var(--muted);white-space:nowrap}
.pill.ok{color:var(--ok);border-color:var(--ok)}
.pill.bad{color:var(--bad);border-color:var(--bad)}
.pill.warn{color:var(--warn);border-color:var(--warn)}
.pill.accent{color:var(--accent);border-color:var(--accent)}

.bar{height:3px;border-radius:0;background:var(--line);overflow:hidden;min-width:48px}
.bar > i{display:block;height:100%;background:var(--ok)}
.bar.bad > i{background:var(--bad)} .bar.warn > i{background:var(--warn)}

.chips{display:flex;flex-wrap:wrap;gap:5px;align-items:center}
.chip{font-size:11.5px;padding:2px 8px;border-radius:var(--radius);border:1px solid var(--line2);
  color:var(--muted);cursor:pointer;background:transparent;font-family:inherit}
.chip:hover{color:var(--text);border-color:var(--dim)}
.chip[aria-pressed]{color:var(--text);border-color:var(--text);background:var(--panel2)}

.empty{padding:26px 14px;text-align:center;color:var(--dim);font-size:12px}
.empty .big{font-size:12.5px;color:var(--muted);margin-bottom:4px}
.empty code{display:inline-block;margin-top:8px;background:var(--bg);border:1px solid var(--line);
  border-radius:var(--radius);padding:3px 7px;color:var(--text);cursor:pointer}

/* ── 键值表 ──────────────────────────────────────────────────── */
.kv{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:0 20px}
.kv > div{display:grid;grid-template-columns:96px minmax(0,1fr);gap:8px;padding:4px 0;
  border-bottom:1px solid var(--line);align-items:start}
.kv .k{color:var(--dim);font-size:11px;white-space:nowrap;padding-top:1px}
.kv .v{font-family:var(--mono);font-size:11.5px;word-break:break-word;line-height:1.5}
.block{margin-top:8px;padding:7px 9px;border-left:2px solid var(--line2);background:var(--panel2);
  font-size:11.5px;white-space:pre-wrap;word-break:break-word;line-height:1.55}
.block b{display:block;font-size:10.5px;color:var(--dim);font-weight:500;margin-bottom:2px}

pre.diff{margin:0;background:var(--bg);border:1px solid var(--line);padding:8px 10px;
  overflow:auto;max-height:340px;font-family:var(--mono);font-size:11px;line-height:1.55;
  white-space:pre-wrap;word-break:break-word}
pre.diff .add{color:var(--ok)} pre.diff .del{color:var(--bad)} pre.diff .ctx{color:var(--dim)}
pre.raw{margin:0;background:var(--bg);border:1px solid var(--line);padding:8px 10px;
  overflow:auto;max-height:420px;font-family:var(--mono);font-size:10.5px;line-height:1.55}

/* ── 走势 ────────────────────────────────────────────────────── */
/* 坐标轴文字是叠在 svg 上的 div，不是 <text>：svg 用 preserveAspectRatio=none
   随宽度伸缩，字形也会被一起横向拉宽（在 1500px 卡片上是 2.3 倍）。 */
.spark-wrap{position:relative}
.spark{display:block;width:100%;height:132px}
.spark .grid{stroke:var(--line);stroke-width:1}
.spark .base{stroke:var(--line2);stroke-width:1}
.spark .line{fill:none;stroke:var(--accent);stroke-width:1.25;stroke-linejoin:round;stroke-linecap:round}
.spark .pt{fill:var(--panel);stroke:var(--accent);stroke-width:1.5}
.spark .pt.bad{stroke:var(--bad)} .spark .pt.ok{stroke:var(--ok)}
.spark .hit{fill:transparent;stroke:none}
.spark-y{position:absolute;left:0;transform:translateY(-50%);font-family:var(--mono);
  font-size:10.5px;line-height:1;color:var(--muted);font-variant-numeric:tabular-nums}
.spark-x{position:absolute;bottom:1px;font-family:var(--mono);font-size:10.5px;
  line-height:1;color:var(--dim)}

.skeleton{height:10px;background:var(--panel2);border:1px solid var(--line)}

.toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.toolbar .grow{flex:1}

.detail-head{display:flex;flex-wrap:wrap;align-items:flex-start;gap:10px}
.detail-head .t{font-family:var(--mono);font-size:12.5px;line-height:1.45;word-break:break-all}
.detail-head .meta{font-size:11px;color:var(--dim);margin-top:3px}
.detail-head .grow{flex:1}
.fail-list{margin:5px 0 0;padding-left:16px;color:var(--bad);font-size:11.5px}
.fail-list li{margin:1px 0}
.taskbox{margin-top:6px;padding:7px 9px;border-left:2px solid var(--line2);background:var(--panel2);
  color:var(--muted);font-size:11.5px;white-space:pre-wrap;line-height:1.55}

/* ── 逐条用例 ────────────────────────────────────────────────── */
/* 展开的详情收进竖线里：原先它和数据行同色同基线，taskbox 的文字比同级 trace 行
   还靠右 9px —— 一段正文出现两条左对齐线，最下面那行就像掉在表格外面。 */
.case-bar{display:flex;align-items:center;gap:10px;padding:8px 14px;
  border-bottom:1px solid var(--line)}
.case-bar .grow{flex:1}
.tbl .caret{display:inline-block;width:0;height:0;margin-right:7px;vertical-align:2px;
  border-left:4px solid var(--dim);border-top:3px solid transparent;
  border-bottom:3px solid transparent;transition:transform .12s}
.tbl tr.open .caret{transform:rotate(90deg);border-left-color:var(--accent)}
.tbl tr.detail-row:hover{background:none}
.tbl td.detail{padding:0 14px 12px}
.case-detail{border-left:2px solid var(--line2);padding:1px 0 1px 11px}
.case-detail .taskbox{border-left:0}
.case-detail > :first-child{margin-top:0}
/* 9px 与 taskbox 的 padding-left 对齐 —— 正文与事实行必须共用一条左边界 */
.case-detail .meta{margin-top:5px;padding-left:9px;font-size:10.5px;color:var(--dim)}
.case-detail .meta .lbl{display:inline-block;min-width:36px}
.case-detail .tid{font-size:10px;color:var(--muted);background:var(--panel2);
  border:1px solid var(--line);padding:0 4px;border-radius:2px}
.case-detail .cap{color:var(--dim);margin-bottom:3px}

/* ── 覆盖层 ──────────────────────────────────────────────────── */
.palette{position:fixed;inset:0;background:rgba(0,0,0,.55);display:none;
  align-items:flex-start;justify-content:center;z-index:50;padding-top:10vh}
body.light .palette{background:rgba(26,27,30,.28)}
.palette.on{display:flex}
.palette .box{width:min(520px,92vw);background:var(--panel);border:1px solid var(--line2);
  border-radius:4px;overflow:hidden}
.palette input{width:100%;border:0;outline:0;background:transparent;color:var(--text);
  font:inherit;font-size:12.5px;padding:11px 13px;border-bottom:1px solid var(--line)}
.palette ul{list-style:none;margin:0;padding:4px;max-height:44vh;overflow:auto}
.palette li{padding:6px 8px;border-radius:var(--radius);display:flex;gap:8px;align-items:center;
  cursor:pointer;font-size:12px}
.palette li[aria-selected]{background:var(--panel2);box-shadow:inset 2px 0 0 var(--text)}
.palette li small{margin-left:auto;color:var(--dim);font-family:var(--mono);font-size:10.5px}

.toast{position:fixed;right:16px;bottom:16px;background:var(--panel);border:1px solid var(--line2);
  border-radius:var(--radius);padding:6px 11px;font-size:11.5px;opacity:0;transform:translateY(4px);
  transition:.15s;pointer-events:none;z-index:60}
.toast.on{opacity:1;transform:none}

.auth{max-width:380px;margin:12vh auto;padding:18px;background:var(--panel);
  border:1px solid var(--line);border-radius:4px}
.auth h2{margin:0 0 5px;font-size:13.5px;font-weight:600}
.auth p{margin:0 0 12px;color:var(--dim);font-size:11.5px;line-height:1.6}
.auth input{width:100%;padding:7px 9px;border-radius:var(--radius);border:1px solid var(--line2);
  background:var(--bg);color:var(--text);font:inherit;font-size:12.5px;margin-bottom:8px}
.auth button{width:100%;padding:7px;border-radius:var(--radius);border:1px solid var(--text);
  background:var(--text);color:var(--bg);font:inherit;font-size:12.5px;font-weight:600;cursor:pointer}

@media (max-width:900px){
  .app{grid-template-columns:1fr}
  .side{position:static;height:auto;flex-direction:row;align-items:center;
    overflow-x:auto;padding:8px 10px;border-right:0;border-bottom:1px solid var(--line)}
  .side .ws,.side .foot,.side .spacer,.brand span{display:none}
  .brand{padding:0 8px 0 0}
  .nav{flex-direction:row;gap:2px}
  .wrap{padding:12px}
  .top{padding:10px 12px}
  .search{min-width:0}
  .cards{grid-auto-flow:row;grid-auto-columns:auto;
    grid-template-columns:repeat(auto-fit,minmax(140px,1fr))}
  .card{border-left:0;border-top:1px solid var(--line)}
  .card:nth-child(-n+2){border-top:0}
}
`;
