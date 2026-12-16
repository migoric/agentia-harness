/**
 * 旗标白名单 —— 拼错就退出码 2 的**唯一**来源。
 *
 * 为什么单独成一个模块：它此前内联在 `cli.ts` 里，而那个文件一被 import 就跑 `main()`，
 * 于是「文档列的命令 / 参数」与「白名单收的命令 / 参数」之间没有守卫可写 —— 而本仓的
 * 世界观是「会漂移的靠机制拦」。现在 `tests/docs/cli-doc.test.ts` 直接对着这份表核
 * `docs/cli.md`。
 */

/** 全局 flag —— 每个命令都收；其余按命令白名单给（拼错就退出码 2） */
export const GLOBAL_FLAGS = ['root', 'agent', 'json'] as const;
export const COMMAND_FLAGS: Readonly<Record<string, readonly string[]>> = {
  init: [],
  run: [],
  eval: [
    'save',
    'only',
    'keep-traces',
    'timeout',
    'concurrency',
    'retries',
    'repeat',
    'no-history',
    'remote',
    'token-env',
    // 远程副作用断言：声明「对方会在 A2A metadata 里带回世界快照」
    'remote-world',
    // 判官：给了才打分；只写 --judge 时用被测对象同一个模型
    'judge',
  ],
  benchmark: ['models', 'agents', 'only', 'repeat', 'concurrency', 'timeout', 'retries', 'judge'],
  dataset: ['only', 'concurrency', 'timeout', 'retries'],
  report: ['max-token-growth', 'max-cost-growth', 'allow-case-set-change', 'no-history'],
  trace: ['tail'],
  diff: ['tail'],
  harvest: ['task', 'from-report'],
  evidence: ['from-report', 'id'],
  lock: ['check'],
  // 余额查询不发模型调用，但**要 key**：缺 key 时由命令自己报（它能说得更准，
  // 比如「端点支持但 .env 里没有 DEEPSEEK_API_KEY」），不走统一的凭据闸
  balance: [],
  history: ['tail', 'check'],
  rsi: [
    'dry-run',
    'max-modes',
    'max-verify',
    'search',
    'max-cost',
    'max-tokens',
    'rounds',
    'shrink-every',
    'ablate',
    'max-ablate',
    'ablate-min-gain',
    'no-promote',
    // 结构旋钮：缺省 0（只改正文与数值策略），见 rsi/knobs.ts
    'knobs',
    // 人审闸：达到这一级的结构改动不自动落盘（缺省 l3）
    'require-approval',
    // `rsi accept --pending <id>`：放行一条待批（不重跑评测、不需要模型凭据）
    'pending',
    'revert',
    'from',
    'timeout',
    'concurrency',
    'retries',
    'repeat',
    'repair',
    'watch',
    'every',
    'max-rounds',
    'until',
    // 停手通知：把同一份 JSON 喂给外部命令（webhook 的一层壳）；落盘不依赖它
    'on-stop',
    // 远程验证：候选会写到服务读的那个文件里（`remote` 段给映射，`allowStaging` 签字）
    'remote',
    // 远程副作用断言：声明「服务会在 A2A metadata 里带回世界快照」
    'remote-world',
    // 判官：基线 / 候选 / 留出集 / regress 必须用**同一个**判官，否则两边的
    // 通过率差里混着判官的口味（调优里的 `judge` 见 `tuningOf`）
    'judge',
    // 预检发现「本地与远端不一致」时，显式用本地覆盖远端
    'sync-remote',
    // `rsi case draft`：给哪条用例起草、从哪次采纳、最多几条断言
    'case',
    // `rsi case draft --mode <失败模式id>`：那个模式下的**全部**失败用例一次起草（C1）。
    // 漏在这里的后果不是「报错很难懂」而是「批量起草整个功能用不了」——
    // `case.ts` 里读得到这个 flag，但参数白名单先把它拦下了
    'mode',
    'max-assertions',
  ],
  patch: ['yes', 'verify', 'eval', 'timeout', 'revert'],
  serve: ['port', 'host', 'timeout'],
  db: ['before', 'yes'],
};
