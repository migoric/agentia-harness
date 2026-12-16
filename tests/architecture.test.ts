import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  CONFIG_FALLBACKS_ATTR,
  CONTEXT_BUDGET_EVENT,
  LLM_FALLBACK_EVENT,
  MENU_HASH_ATTR,
  MENU_NAMES_ATTR,
  PROMPTS_VERSIONS_ATTR,
  TOOL_INPUT_EVENT,
  TOOL_OUTPUT_EVENT,
  USAGE_MISSING_EVENT,
  USAGE_PARTIAL_EVENT,
} from '@migor/agentia';

/**
 * 架构守卫 —— 用测试守住「分层」这件事。
 *
 * 分层写在文档里等于没有：第一次赶工就会有人 `import` 上层的模块，而 TS 不会抱怨。
 * 这里把 `src/index.ts` 头注里那三条依赖方向变成断言，越界立刻红。
 *
 * 与 agentia 主仓同一个立场：约束要**可执行**，否则它只是愿望。
 */
const SRC = join(import.meta.dirname, '..', 'src');

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (name.endsWith('.ts')) out.push(full);
  }
  return out;
}

/**
 * 把注释换成等长空格（保留行号与列号），字符串字面量原样保留。
 *
 * 为什么需要它：下面 `importsOf` 要同时认静态与动态 import，而动态 import 的写法
 * 很容易在注释里被举例（`// 别写 await import('../server/web.js')`）。把注释当代码
 * 扫出来的误报，代价是「下一个人去删守卫」—— 那比没有守卫更糟。
 */
function stripComments(text: string): string {
  const out = text.split('');
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      i++;
      while (i < text.length && text[i] !== ch) {
        if (text[i] === '\\') i++;
        i++;
      }
      i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') out[i++] = ' ';
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] !== '\n') out[i] = ' ';
        i++;
      }
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 2;
      continue;
    }
    i++;
  }
  return out.join('');
}

/**
 * 取**运行时**的动态 import。
 *
 * `import('./x.js').Type` 与 `typeof import('./x.js')` 是**类型查询**（TS 会在编译期
 * 擦掉），不是模块加载 —— 它们后面紧跟 `.` / `[`，据此排除。其余全部算真加载。
 */
function dynamicSpecsOf(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\bimport\s*\(\s*'([^']+)'\s*\)/g)) {
    const spec = m[1];
    if (spec === undefined) continue;
    const end = m.index + m[0].length;
    const next = text.slice(end).trimStart()[0];
    if (next === '.' || next === '[') continue; // 类型查询
    if (/\btypeof\s*$/.test(text.slice(Math.max(0, m.index - 12), m.index))) continue;
    out.push(spec);
  }
  return out;
}

/**
 * 文件里的模块依赖 —— 静态 `from '...'` 与动态 `import('...')` 都算。
 *
 * 2026-12-02 之前这里只匹配 `from '...'`，注释还写着「动态 import 在本仓没有」。
 * 而它已经有了三处，其中两处正好落在被明令禁止反向依赖的 `store/` ——
 * 一个 `await import('../server/web.js')` 能绕过全部六条分层断言，CI 仍绿。
 * 守卫的盲区比守卫的缺失更危险：它给出的是「已经守住了」的错觉。
 */
function importsOf(file: string): { spec: string; resolved: string | null }[] {
  const text = stripComments(readFileSync(file, 'utf8'));
  const specs = [
    ...Array.from(text.matchAll(/from\s+'([^']+)'/g), (m) => m[1]),
    ...dynamicSpecsOf(text),
  ];
  const out: { spec: string; resolved: string | null }[] = [];
  for (const spec of specs) {
    if (spec === undefined) continue;
    // ESM 约定里 import 写的是 `.js`，源文件是 `.ts` —— 归一化到磁盘上的真实文件名
    const raw = spec.startsWith('.') ? resolve(dirname(file), spec) : null;
    out.push({
      spec,
      resolved: raw === null ? null : raw.endsWith('.js') ? `${raw.slice(0, -3)}.ts` : raw,
    });
  }
  return out;
}

function label(file: string): string {
  return relative(SRC, file);
}

/**
 * 上游 trace 词汇表 —— 0.10.14 起全部在 `@migor/agentia` 的公共导出面上。
 *
 * 本仓此前复制过一份字面量（`run/trace-events.ts`，已随 0.10.14 删除）。下面两条守卫
 * 保证它不会再长回来。理由不是整洁：抄字面量的失败方式**不是报错**，而是上游改名之后
 * 静默读到 0 条 —— 工具序列变成空、`usage.missing` 判据恒真。那种错不会有人发现，
 * 直到两份跑分被拿来比较并得出「没有退步」。
 */
const TRACE_VOCAB = [
  'tool.input',
  'tool.output',
  'usage.missing',
  'usage.partial',
  'context.budget',
  'llm.fallback',
  'config.fallbacks',
  // 2026-11-27：菜单签名与 @Prompt 资产版本表 —— 与上面几个同性质（包外读者出现 ⇒
  // 必须从上游取）。它们此前是 agentia `engine/loop.ts` 里的裸字面量，0.10.16 起外发。
  'tools.menuHash',
  'tools.names',
  'prompts.versions',
] as const;

/**
 * 取**代码区**的字符串字面量，跳过注释。
 *
 * 为什么不用 TS 的 AST：本仓装的是 typescript 7（native port），它的 JS 入口只剩
 * `version` / `versionMajorMinor`，`createSourceFile` 已经没有了（`node -e` 探过）。
 * 为一个 7 元素的黑名单再引一个解析器不划算，所以这里做一次够用的扫描。
 *
 * 为什么不能用裸正则：`src/run/model-read.ts` 的注释里就写着「上游会记 `usage.partial`」。
 * 正则会把这种**注释里的举例**算成违规，于是下一个人只好把守卫删掉 —— 那等于没有守卫。
 */
function codeLiterals(file: string): { text: string; line: number }[] {
  const text = readFileSync(file, 'utf8');
  const out: { text: string; line: number }[] = [];
  let line = 1;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\n') {
      line++;
      i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n') line++;
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      const startLine = line;
      let value = '';
      let interpolated = false;
      i++;
      while (i < text.length) {
        const c = text[i];
        if (c === '\\') {
          // 转义原样保留（不解释 \n / \u）：本仓词汇表里没有转义，保留反而不会误判
          value += c + (text[i + 1] ?? '');
          i += 2;
          continue;
        }
        if (c === quote) {
          i++;
          break;
        }
        // 带插值的模板串不是一个静态字面量，不参与比对
        if (quote === '`' && c === '$' && text[i + 1] === '{') interpolated = true;
        if (c === '\n') line++;
        value += c;
        i++;
      }
      if (!interpolated) out.push({ text: value, line: startLine });
      continue;
    }
    i++;
  }
  return out;
}

describe('架构守卫', () => {
  it('assets/ 是纯文件层：不依赖 agentia，也不依赖任何上层', () => {
    for (const file of walk(join(SRC, 'assets'))) {
      for (const imp of importsOf(file)) {
        assert.doesNotMatch(
          imp.spec,
          /^@migor\//,
          `${label(file)} 不该 import ${imp.spec} —— 资产层要能被纯文件工具复用`,
        );
        if (imp.resolved === null) continue;
        assert.ok(
          imp.resolved.startsWith(join(SRC, 'assets')) ||
            imp.resolved.startsWith(join(SRC, 'util')) ||
            imp.resolved === join(SRC, 'errors.ts'),
          `${label(file)} 越界依赖 ${imp.spec}（资产层只许用 assets/ + util/ + errors）`,
        );
      }
    }
  });

  it('util/ 不认识业务：只依赖其它 util', () => {
    for (const file of walk(join(SRC, 'util'))) {
      for (const imp of importsOf(file)) {
        if (imp.resolved === null) continue;
        assert.ok(
          imp.resolved.startsWith(join(SRC, 'util')),
          `${label(file)} 不该依赖 ${imp.spec} —— util 是被所有层共用的，反过来依赖谁都会成环`,
        );
      }
    }
  });

  it('run/ 与 evals/ 不反向依赖 rsi/', () => {
    for (const dir of ['run', 'evals']) {
      for (const file of walk(join(SRC, dir))) {
        for (const imp of importsOf(file)) {
          assert.doesNotMatch(
            imp.spec,
            /\.\.\/rsi\//,
            `${label(file)} 依赖了 rsi/ ${imp.spec} —— 闭环建在执行之上，反过来就成环了`,
          );
        }
      }
    }
  });

  /**
   * 单个定义的行数上限 —— **这一条是给「文件 ≤400 行」补的漏**。
   *
   * 为什么必须补：文件行数是**能静态检查的代理指标**，于是分解的力量只会朝文件方向
   * 使。2026-11-24 到 12-02 的八天里，文件全部拆到了 400 行以下（最大 399、平均 171），
   * 但 `runCycle` 从 223 行长到 371 行 —— 复杂度没消失，只是从「文件之间」搬到了
   * 「文件之内」，而文件守卫一直是绿的。**代理指标被守住了，它代理的东西没有。**
   *
   * 阈值取 200（而不是 120）：先量了一遍现状，>120 有 27 个、>200 只有 7 个；200 正好
   * 卡在「一屏读不完」的分界上，且立刻可用 —— 一个需要先重构一遍才能打开的守卫，
   * 结果是没人打开它。
   *
   * 只扫 `function` 与 `class`（不扫箭头函数常量与模板字面量）：那两种形态的结束位置
   * 在这份代码里是确定的（列 0 的 `}`），而模板常量本来就该长 —— 它们的数据形态是
   * HTML/CSS，拆开只会让「这一页长什么样」需要跨三个文件拼。
   */
  const MAX_DEFINITION_LINES = 200;
  /** 允许超长的定义。key = `相对 src 的路径:名字`；每条都必须写清为什么不能拆 */
  const LONG_OK: Record<string, string> = {
    'rsi/verify/remote.ts:RemoteStager':
      '远程撤台的事务壳：stage/commit/rollback 三步共享同一个 #plan 状态，拆成多个类会把「撤台」的原子性散到三处',
    'rsi/propose/propose.ts:LlmProposer':
      '提案器的单个方法体（构造提示词 → 调用模型 → 解析补丁 → 自检），中间状态是 this 上的配置与校准',
    'store/pg.ts:PgStore':
      'ReadStore 的库实现，七个读方法各自 10~30 行，共享连接与参数化查询的约定；拆成类只会多一层转发',
  };

  it(`单个 function/class 不超过 ${MAX_DEFINITION_LINES} 行（文件守卫管不到函数）`, () => {
    const found: Record<string, number> = {};
    for (const file of walk(SRC)) {
      const lines = readFileSync(file, 'utf8').split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line === undefined) continue;
        const m =
          /^(?:export )?(?:async )?function (\w+)/.exec(line) ??
          /^(?:export )?class (\w+)/.exec(line);
        if (m === null) continue;
        const name = m[1];
        if (name === undefined) continue;
        let j = i + 1;
        while (j < lines.length && lines[j] !== '}') j++;
        const size = j - i + 1;
        if (size > MAX_DEFINITION_LINES) found[`${label(file)}:${name}`] = size;
      }
    }
    const over = Object.keys(found).filter((k) => LONG_OK[k] === undefined);
    assert.deepEqual(
      over.map((k) => `${k}（${found[k]} 行）`),
      [],
      `这些定义超过 ${MAX_DEFINITION_LINES} 行 —— 文件守卫看不见它们，所以它们会一直长；` +
        '按职责拆（一次拆一段，每段各自可测），或加进 LONG_OK 并写清为什么不能拆',
    );
    const stale = Object.keys(LONG_OK).filter((k) => found[k] === undefined);
    assert.deepEqual(stale, [], 'LONG_OK 里的这些已经不超长了 —— 删掉，过期的豁免会掩护下一次退化');
  });

  /**
   * `rsi/` 的子域 —— 一张「谁可以依赖谁」的表。
   *
   * 为什么要有这张表：这个域曾经是 72 个文件平铺在一个目录里，改名、找文件、判断
   * 「改这处会不会波及验证」全靠文件名前缀。分区之后，如果没有断言，下一次赶工会
   * 从 `propose/` 直接 import `accept/`，两个域就重新长在一起了 —— 而 TS 不会抱怨。
   *
   * 数字是**阶段顺序**，不是重要性：读到小的可以往下，读到大的不行。
   * `budget` 是服务（只依赖根），放在最底；`cycle` 是编排者，谁都能用、它用所有人。
   */
  const RSI_RANK: Record<string, number> = {
    record: 1,
    budget: 1,
    detect: 2,
    propose: 3,
    verify: 4,
    accept: 5,
    case: 5,
    code: 5,
    cycle: 6,
  };

  it('rsi/ 根目录只放域入口与共享词汇', () => {
    const ALLOWED = new Set(['loop.ts', 'types.ts', 'options.ts', 'paths.ts']);
    const files = readdirSync(join(SRC, 'rsi')).filter((n) => n.endsWith('.ts'));
    const extra = files.filter((n) => !ALLOWED.has(n));
    assert.deepEqual(
      extra,
      [],
      `rsi/ 根目录多了 ${extra.join('、')} —— 根是入口（loop）+ 共享词汇（types/options/paths），` +
        '新模块要落到对应子域，否则又会退回「72 个文件平铺」',
    );
  });

  it('rsi/ 子域之间只许向下依赖（不许从验证回指提案之外的更晚阶段）', () => {
    const RSI = join(SRC, 'rsi');
    const region = (file: string): string => {
      const parts = relative(RSI, file).split('/');
      return parts.length === 1 ? '(root)' : (parts[0] ?? '(root)');
    };
    for (const file of walk(RSI)) {
      const from = region(file);
      if (from === '(root)') continue; // 根是装配面：入口按定义要认识所有阶段
      for (const imp of importsOf(file)) {
        if (imp.resolved === null || !imp.resolved.startsWith(RSI)) continue;
        const to = region(imp.resolved);
        if (to === '(root)' || to === from) continue;
        assert.ok(
          (RSI_RANK[to] ?? 99) <= (RSI_RANK[from] ?? 99),
          `${label(file)} 依赖了 ${to}/（${imp.spec}）—— ${to} 是更晚的阶段（${from} 在它之前），` +
            '回指会让两个域重新耦合；共用的词汇请放到 rsi/types.ts 或 rsi/options.ts',
        );
      }
    }
  });

  /**
   * `rsi/cycle/` **内部**的三层 —— `rsi/` 那张表只管到「子域」，`cycle/` 里 12 个文件
   * 此前一条约束都没有。
   *
   * 它是编排层（rank 6，谁都能 import），正因如此最容易长出跨层捷径：
   * `watch.ts` 直接调 `apply-winner` —— 看起来完全正常，但「谁决定什么时候落盘」就
   * 有两处答案了。三层划分来自实测的依赖图，不是理想图：
   *
   * - **叶子**（只 import 别人的类型或更早的阶段）：类型、记录出口、单步动作；
   * - **组合**：把叶子接成一段，各自只做一件事（开一轮 / 验候选 / 定赢家）；
   * - **多轮**：`rounds` 与 `watch` —— 它们调的是「一整轮」，不是段。
   */
  const CYCLE_RANK: Record<string, number> = {
    'cycle-report': 1,
    'cycle-sink': 1,
    'apply-winner': 1,
    'holdout-apply': 1,
    'cycle-calls': 1,
    'plan-gates': 1,
    // 叶子：读历史 + 纯比较，不含判定、不写盘 —— 组合层（开一轮 / 验候选）都要用它
    'prior-attempts': 1,
    pareto: 1,
    'merge-proposal': 1,
    'candidate-search': 2,
    'open-cycle': 2,
    'report-build': 2,
    'verify-candidates': 2,
    'decide-winner': 2,
    rounds: 3,
    watch: 3,
  };

  it('rsi/cycle/ 内部只许向下依赖（叶子 → 组合 → 多轮）', () => {
    const CYCLE = join(SRC, 'rsi', 'cycle');
    for (const file of walk(CYCLE)) {
      const from = CYCLE_RANK[basename(file, '.ts')] ?? 99;
      for (const imp of importsOf(file)) {
        if (imp.resolved === null || !imp.resolved.startsWith(`${CYCLE}/`)) continue;
        const name = basename(imp.resolved, '.ts');
        const to = CYCLE_RANK[name] ?? 99;
        assert.ok(
          to <= from,
          `${label(file)} 依赖了 cycle/${name}（${imp.spec}）—— 那是更靠上的一层；` +
            '跨层调用会让「谁决定这件事」出现第二个答案，请经过组合层',
        );
      }
    }
  });

  it('rsi/cycle/ 的每个文件都登记了层级（新增文件必须想清它属于哪一层）', () => {
    const CYCLE = join(SRC, 'rsi', 'cycle');
    const unranked = readdirSync(CYCLE)
      .filter((n) => n.endsWith('.ts') && CYCLE_RANK[basename(n, '.ts')] === undefined)
      .map((n) => `cycle/${n}`);
    assert.deepEqual(
      unranked,
      [],
      '这些文件还没进 CYCLE_RANK —— 不登记就等于自动获得 99（最上层），' +
        '它能 import 任何人而守卫不会说话。说清它属于哪一层，再决定要不要拦',
    );
  });

  /**
   * `cli/commands/` 下不许有孤儿文件。
   *
   * 这一层此前唯一的纪律是「命令名对得上」，而漏接命令的症状极安静：文件写了、
   * tsc 绿、测试绿，`harness <新命令>` 却是「未知命令」—— 因为没人 import 它。
   * 反向也成立：删掉命令表里的一项，剩下的文件永远不会再被调用。
   *
   * 判据用「有人 import 它」而不是「出现在 case 语句里」：`observe.ts` 一个文件导出
   * 三个命令、`run.ts` 两个，按 case 名去对文件是错的抽象。
   */
  it('cli/commands/ 下没有孤儿文件（写了命令却忘了接进命令表）', () => {
    const CMDS = join(SRC, 'cli', 'commands');
    const referenced = new Set<string>();
    for (const file of walk(SRC)) {
      for (const imp of importsOf(file)) {
        if (imp.resolved !== null) referenced.add(imp.resolved);
      }
    }
    const orphans = walk(CMDS)
      .filter((f) => !referenced.has(f))
      .map((f) => label(f));
    assert.deepEqual(orphans, [], '这些文件没有任何地方 import —— 命令写了却没接进命令表');
  });

  /**
   * `run/` 的子域 —— 第三张表，理由与前两张相同，只是证据来自**实测的依赖矩阵**。
   *
   * 迁移前 23 个文件平铺：执行（runner）、trace 事实、远程、读上游能力面、桩运行时
   * 混在一层，而隔壁 `rsi/`（9 个子域）与 `evals/`（5 个）都分了。同仓三种粒度，
   * 找「改 trace 的读取会不会波及远程」只能靠打开文件。
   *
   * 表里的顺序不是重要性，是**依赖方向**：`stub`/`trace` 是两个叶子（谁都不认识），
   * `assembly` 把它们装成 app，`probe` 读装配出来的菜单与模型面，`remote` 在最上
   * （它要复用跑一条用例的 `case-runner`，而那个留在根）。根是编排面，按定义认识所有子域。
   */
  const RUN_RANK: Record<string, number> = {
    trace: 1,
    stub: 1,
    assembly: 2,
    probe: 3,
    remote: 4,
  };

  it('run/ 根目录只放编排入口', () => {
    const ALLOWED = new Set(['runner.ts', 'case-runner.ts', 'turn-merge.ts']);
    const files = readdirSync(join(SRC, 'run')).filter((n) => n.endsWith('.ts'));
    const extra = files.filter((n) => !ALLOWED.has(n));
    assert.deepEqual(
      extra,
      [],
      `run/ 根目录多了 ${extra.join('、')} —— 根只放编排（runner / case-runner / 多轮合并），` +
        '其余落到 assembly/ trace/ stub/ probe/ remote/ 之一，否则会退回「23 个文件平铺」',
    );
  });

  it('run/ 子域之间只许向下依赖（trace/stub → assembly → probe → remote）', () => {
    const RUN = join(SRC, 'run');
    const region = (file: string): string => {
      const parts = relative(RUN, file).split('/');
      return parts.length === 1 ? '(root)' : (parts[0] ?? '(root)');
    };
    for (const file of walk(RUN)) {
      const from = region(file);
      if (from === '(root)') continue;
      for (const imp of importsOf(file)) {
        if (imp.resolved === null || !imp.resolved.startsWith(RUN)) continue;
        const to = region(imp.resolved);
        if (to === '(root)' || to === from) continue;
        assert.ok(
          (RUN_RANK[to] ?? 99) <= (RUN_RANK[from] ?? 99),
          `${label(file)} 依赖了 ${to}/（${imp.spec}）—— ${to} 在 ${from} 之后，` +
            '回指会让执行层的子域重新粘在一起；共用的形状放 run/ 根或各自的 types',
        );
      }
    }
  });

  it('cli/ 根只放命令入口的装配（渲染 / 诊断 / 远程各有归处）', () => {
    // `flag-spec.ts` 就是「参数」本身（命令与旗标白名单）—— 它从 `cli.ts` 抽出来是
    // 为了让文档守卫能 import：`cli.ts` 一被 import 就跑 `main()`
    const ALLOWED = new Set([
      'args.ts',
      'context.ts',
      'flag-spec.ts',
      'init.ts',
      'require-model.ts',
    ]);
    const files = readdirSync(join(SRC, 'cli')).filter((n) => n.endsWith('.ts'));
    const extra = files.filter((n) => !ALLOWED.has(n));
    assert.deepEqual(
      extra,
      [],
      `cli/ 根目录多了 ${extra.join('、')} —— 命令进 commands/，渲染进 render/，` +
        '诊断进 diagnose/，远程阶段编排进 remote/；根只留参数、上下文、初始化',
    );
  });

  it('src/ 根只放公共出口与跨层词汇（配置不许散成 config-*.ts）', () => {
    const ALLOWED_FILES = new Set(['index.ts', 'cli.ts', 'errors.ts', 'version.ts']);
    const entries = readdirSync(SRC);
    const extraFiles = entries.filter((n) => n.endsWith('.ts') && !ALLOWED_FILES.has(n));
    assert.deepEqual(
      extraFiles,
      [],
      `src/ 根多了 ${extraFiles.join('、')} —— 根只放公共出口（index）、CLI 入口（cli）、` +
        '错误码（errors）与版本（version）；配置切面进 config/，其余按层建目录',
    );
  });

  it('store/ 不依赖宿主层（server/、cli/）', () => {
    for (const file of walk(join(SRC, 'store'))) {
      for (const imp of importsOf(file)) {
        if (imp.resolved === null) continue;
        const host =
          imp.resolved.startsWith(join(SRC, 'server')) || imp.resolved.startsWith(join(SRC, 'cli'));
        assert.ok(
          !host,
          `${label(file)} 依赖了 ${imp.spec} —— store 是数据层，宿主与它方向相反；` +
            '读数适配器放 store/read/，不要在 server 里反向供应',
        );
      }
    }
  });

  /**
   * 动态 import 的白名单 —— **必须一条一条登记**，不许「有就让它有」。
   *
   * 为什么比「放开检测」更安全：动态 import 在本仓只有一个正当理由 —— **可选依赖**。
   * 静态 import 一个没装的包会让整个进程起不来（连 `--help` 都用不了），所以那两三处
   * 必须延后到真正需要时。除此之外，`await import()` 的用处只剩下「绕过上面的分层断言」，
   * 而它绕得干干净净：`resolved` 是运行时才算出来的，静态分析本来就看不见。
   *
   * 所以这条断言的口径是：**出现即违规，除非登记过**。多一条少一条都红 ——
   * 少一条说明这份清单过期了，而过期的清单会让人以为「这里本来就这么写的」。
   */
  it('动态 import 必须逐条登记（它是绕过分层断言的唯一通道）', () => {
    const ALLOWED: Record<string, string> = {
      // `pg` 是可选的 peer：没装的机器也要能跑 `harness rsi status`
      'store/connect.ts': 'pg',
      // 连库动作本身延后：`store/index.ts` 在没装 pg 时不许因为加载 connect 而炸
      'store/index.ts': './connect.js',
      // 迁移表只有 `harness db` 用得上，其余命令不该把它读进内存
      'cli/commands/db.ts': '../../store/schema.js',
    };
    const found: Record<string, string> = {};
    for (const file of walk(SRC)) {
      for (const spec of dynamicSpecsOf(stripComments(readFileSync(file, 'utf8')))) {
        found[label(file)] = spec;
      }
    }
    const undeclared = Object.keys(found).filter((f) => ALLOWED[f] !== found[f]);
    assert.deepEqual(
      undeclared.map((f) => `${f} → ${found[f]}`),
      [],
      '这些动态 import 没登记 —— 如果不是「可选依赖」，请改成静态 import（否则它绕过了全部分层断言）',
    );
    const stale = Object.keys(ALLOWED).filter((f) => found[f] !== ALLOWED[f]);
    assert.deepEqual(stale, [], '清单里的这些已经不在了 —— 删掉，过期的清单会让人以为现状如此');
  });

  /**
   * `evals/` 的子域 —— 与 `rsi/` 同一张表，理由也相同：28 个文件平铺时，「改一条断言
   * 会不会碰到执行细节」只能靠打开文件确认。数字是**阶段顺序**：读到小的可以往下，
   * 读到大的不行。
   *
   * `judge` 在最底不是因为它简单，而是它谁都认识、却谁都不认识它之外的：起草用例要读
   * 评分标准，跑一轮要调判官，它必须在那两者下面。`gate` 在最上，因为回归门要读报告与
   * 历史——它是唯一有否决权的东西，反过来让谁依赖它，都会把「否决」变成「可协商」。
   */
  const EVALS_RANK: Record<string, number> = {
    judge: 1,
    case: 2,
    report: 3,
    run: 4,
    // bench 在 run 之上、gate 之下：它编排多臂 runSuite（要读用例与报告形状），
    // 但**不许**碰 gate 的否决权 —— 跑分是读数，不是判据
    bench: 5,
    // dataset 与 bench 同级：它在 case/run/report 之上（按行跑 agent 收集输出、
    // 记住采集时的数据集指纹），也只产读数、不碰 gate 的否决权
    dataset: 5,
    gate: 6,
  };

  it('evals/ 根目录只放共享词汇', () => {
    const ALLOWED = new Set(['types.ts']);
    const files = readdirSync(join(SRC, 'evals')).filter((n) => n.endsWith('.ts'));
    const extra = files.filter((n) => !ALLOWED.has(n));
    assert.deepEqual(
      extra,
      [],
      `evals/ 根目录多了 ${extra.join('、')} —— 根只放 types.ts（用例与结果的共享形状），` +
        '新模块要落到 case/ run/ report/ gate/ judge/ 之一，否则会慢慢退回平铺',
    );
  });

  it('evals/ 子域之间只许向下依赖（不许从跑分回指判定之外的上层）', () => {
    const EVALS = join(SRC, 'evals');
    const region = (file: string): string => {
      const parts = relative(EVALS, file).split('/');
      return parts.length === 1 ? '(root)' : (parts[0] ?? '(root)');
    };
    for (const file of walk(EVALS)) {
      const from = region(file);
      if (from === '(root)') continue; // 根是词汇表：所有子域都可以从它取类型
      for (const imp of importsOf(file)) {
        if (imp.resolved === null || !imp.resolved.startsWith(EVALS)) continue;
        const to = region(imp.resolved);
        if (to === '(root)' || to === from) continue;
        assert.ok(
          (EVALS_RANK[to] ?? 99) <= (EVALS_RANK[from] ?? 99),
          `${label(file)} 依赖了 ${to}/（${imp.spec}）—— ${to} 是更晚的阶段（${from} 在它之前），` +
            '回指会把两个阶段重新粘起来；共用形状放 evals/types.ts，别新开一个横切文件',
        );
      }
    }
  });

  /**
   * 执行层不许认识评测台。
   *
   * `run/` 产出 `RunOutcome`/`Trace`，`evals/` 在它之上做断言与回归门。此前
   * `stop-reason.ts` 与 `tool-events.ts` 住 `evals/`，而 `run/runner.ts`、`run/remote.ts`
   * 反过来 import 它们——于是「跑一次」这件事依赖了「怎么给这次跑分打分」。症状很具体：
   * 想改评测口径时，`run/` 会跟着编译失败；想复用执行层就得连评测模型一起搬走。
   * 两个文件已下沉到 `run/`，这条守卫保证它们不会再被搬回去。
   */
  it('run/ 不依赖 evals/（执行层低于评测台）', () => {
    for (const file of walk(join(SRC, 'run'))) {
      for (const imp of importsOf(file)) {
        if (imp.resolved === null) continue;
        assert.ok(
          !imp.resolved.startsWith(join(SRC, 'evals')),
          `${label(file)} 依赖了 ${imp.spec} —— 执行层不该认识断言与回归门；` +
            '两边都要读的 trace 事实放 run/（tool-events、stop-reason 就在那里）',
        );
      }
    }
  });

  it('文件名不用序号后缀（`-2.ts` 是拆分的产物，不是职责）', () => {
    const offenders = walk(SRC)
      .map(label)
      .filter((p) => /-\d+\.ts$/.test(p));
    assert.deepEqual(
      offenders,
      [],
      `这些文件靠序号区分：${offenders.join('、')} —— 按内容命名（views-audit 而不是 views2），` +
        '否则读者只能靠打开文件才知道差别',
    );
  });

  it('公共出口不暴露 cli/ 与 server/（它们不是库的一部分）', () => {
    const index = readFileSync(join(SRC, 'index.ts'), 'utf8');
    for (const m of index.matchAll(/from\s+'\.\/([^']+)'/g)) {
      const target = m[1] ?? '';
      assert.ok(
        !target.startsWith('cli') && !target.startsWith('server'),
        `index.ts 导出了 ${target} —— CLI 与 HTTP 面是宿主入口，不是库 API`,
      );
    }
  });

  it('单文件不超过 400 行（超了就说明该拆了）', () => {
    const MAX = 400;
    for (const file of walk(SRC)) {
      const lines = readFileSync(file, 'utf8').split('\n').length;
      assert.ok(lines <= MAX, `${label(file)} 有 ${lines} 行（上限 ${MAX}）—— 拆成两个模块`);
    }
  });

  it('trace 词汇只从 @migor/agentia 取，src/ 里不许自己写一份', () => {
    const offenders: string[] = [];
    for (const file of walk(SRC)) {
      for (const lit of codeLiterals(file)) {
        if ((TRACE_VOCAB as readonly string[]).includes(lit.text)) {
          offenders.push(`${label(file)}:${lit.line}  '${lit.text}'`);
        }
      }
    }
    assert.equal(
      offenders.length,
      0,
      `src/ 里出现了 trace 词汇的字面量 —— 从 @migor/agentia import 同名常量：\n  ${offenders.join('\n  ')}`,
    );
  });

  it('trace 词汇的取值与上游约定逐字一致（改一个字符就是改协议）', () => {
    const actual: Record<(typeof TRACE_VOCAB)[number], string> = {
      'tool.input': TOOL_INPUT_EVENT,
      'tool.output': TOOL_OUTPUT_EVENT,
      'usage.missing': USAGE_MISSING_EVENT,
      'usage.partial': USAGE_PARTIAL_EVENT,
      'context.budget': CONTEXT_BUDGET_EVENT,
      'llm.fallback': LLM_FALLBACK_EVENT,
      'config.fallbacks': CONFIG_FALLBACKS_ATTR,
      'tools.menuHash': MENU_HASH_ATTR,
      'tools.names': MENU_NAMES_ATTR,
      'prompts.versions': PROMPTS_VERSIONS_ATTR,
    };
    assert.deepEqual(
      actual,
      Object.fromEntries(TRACE_VOCAB.map((v) => [v, v])),
      '上游改了某个 trace 词汇的值 —— 这是协议变更，不是重构：本仓的 trace 读取口径、' +
        '以及「两份跑分可比」的判据都建立在这些名字上，改完要同步这条表和 CHANGELOG',
    );
  });
});
