/**
 * Harness —— 统一错误形状。
 *
 * 这里的每个 `code` 都是**可以被程序判断**的（RSI 闭环要靠它区分「该重试」和
 * 「该停下来找人」），所以不允许抛出裸 `Error`：裸 Error 只能靠 message 匹配，
 * 一改文案判定就失效。
 */
export type HarnessErrorCode =
  | 'config.invalid'
  | 'asset.missing'
  | 'asset.invalid'
  | 'lock.mismatch'
  | 'eval.invalid'
  | 'rsi.no_signal'
  | 'rsi.gate_blocked'
  /** 没有可用于对比的基准（没采纳过 / 找不到那次验证记录）—— 属于「用错/没准备好」 */
  | 'rsi.no_baseline'
  /**
   * 记录坏了（半截 JSON / 备份丢了）—— 属于「先别继续，看一眼」而不是「重试会好」。
   *
   * 远程验证会写盘，所以这类记录同时意味着**盘上可能有一个没被验证的提示词**；
   * 与「找不到基准」分开，是因为处置方式完全不同（后者重跑一次就有，前者要人确认）。
   */
  | 'rsi.bad_record'
  | 'run.failed'
  /** 请求体超上限（HTTP 面映射到 413） */
  | 'run.payload_too_large'
  /** 请求本身不合法（不是 JSON / 缺字段）—— HTTP 面映射到 400，与「执行失败」分开 */
  | 'run.bad_request'
  /** 补丁本身不合法（空、二进制、路径逃逸、删文件） */
  | 'code.invalid'
  /** 沙箱验证没通过（测试挂了 / 超时 / 补丁应用不上） */
  | 'code.verify_failed'
  /** 落盘需要人工审批 —— 与「验证失败」区分：这条是流程要求，不是结果 */
  | 'code.unapproved'
  /** 工作区有本地改动 / 回滚前指纹不匹配（会覆盖别人的修改） */
  | 'code.conflict'
  /** 配了数据库但连不上 / 迁移失败 —— 属于「部署问题」，不是数据问题 */
  | 'store.unavailable'
  /** 配了数据库但没装驱动（`pg` 是可选的 peer）—— 提示装哪个包 */
  | 'store.no_driver'
  /** 回填/写入的读数结构不对（文件被手改坏、字段类型不符） */
  | 'store.bad_reading'
  /** 操作面：请求不合法（缺字段/值越界） */
  | 'control.invalid'
  /** 操作面：没有凭据或会话过期 */
  | 'control.unauthorized'
  /** 操作面：角色不够 */
  | 'control.forbidden'
  /** 操作面：没有这个对象（任务/用例/资产/待批） */
  | 'control.not_found'
  /** 操作面：并发冲突（指纹/基线不一致、工作区被占） */
  | 'control.conflict';

export class HarnessError extends Error {
  readonly code: HarnessErrorCode;
  readonly detail: unknown;

  constructor(code: HarnessErrorCode, message: string, detail?: unknown) {
    // `detail` 同时进标准库的 `cause`：本仓之外的日志与上报工具（pino、Sentry、
    // Node 自己的未捕获异常打印）不认我们的约定，但都认这一个字段
    super(message, detail === undefined ? undefined : { cause: detail });
    this.name = 'HarnessError';
    this.code = code;
    this.detail = detail;
  }
}

export function isHarnessError(e: unknown): e is HarnessError {
  return e instanceof HarnessError;
}

/**
 * 把任意抛出物转成可读一行。**默认不吞栈**指的是「默认只给一行，但栈随时能拿」——
 * `deep` 才展开，因为 405 处抛出点里绝大多数是「预期内的失败」，天天打栈会把日志淹掉。
 *
 * `deep` 由 CLI 顶层按 `HARNESS_DEBUG=1` 打开。不开的时候容器里跑一夜只剩一行
 * `[run.failed] 用例执行失败`，而原始 `TypeError`、被包了几层、在哪一行 —— 全丢；
 * 这个仓的价值主张是「无人值守能说清为什么停」，所以深读这条路径必须是**存在**的。
 */
export function describeError(e: unknown, deep = false): string {
  if (!deep) {
    if (e instanceof HarnessError) return `[${e.code}] ${e.message}`;
    if (e instanceof Error) return e.message;
    return String(e);
  }
  return describeDeep(e);
}

/** 原因链最多展开几层：`detail` / `cause` 理论上可以无限套，实际的包装不超过三四层 */
const MAX_CAUSE_DEPTH = 6;

/** 非 `Error` 的 `detail` 打出来会很长（整个响应体、整个配置对象），截断 */
const MAX_DETAIL_CHARS = 400;

function describeDeep(root: unknown): string {
  const out: string[] = [];
  let cur: unknown = root;
  for (let depth = 0; cur !== undefined && depth < MAX_CAUSE_DEPTH; depth++) {
    const pad = '  '.repeat(depth);
    out.push(`${pad}${depth === 0 ? '' : '由: '}${headOf(cur)}`);
    const frames = framesOf(cur);
    if (frames !== '')
      out.push(
        frames
          .split('\n')
          .map((l) => `${pad}${l}`)
          .join('\n'),
      );
    cur = causeOf(cur);
  }
  if (cur !== undefined) out.push(`${'  '.repeat(MAX_CAUSE_DEPTH)}…（原因链更深，已截断）`);
  return out.join('\n');
}

function headOf(e: unknown): string {
  if (e instanceof HarnessError) return `[${e.code}] ${e.message}`;
  if (e instanceof Error) return `${e.name}: ${e.message}`;
  return clip(typeof e === 'string' ? e : safeJson(e));
}

/** 栈的第一行是 `Name: message`，与 `headOf` 重复，所以从第二行起 */
function framesOf(e: unknown): string {
  if (!(e instanceof Error) || typeof e.stack !== 'string') return '';
  const lines = e.stack.split('\n');
  return lines.length <= 1 ? '' : lines.slice(1).join('\n').trimEnd();
}

/**
 * 往下一层找。`detail` 优先于 `cause`：它们通常是同一个值，但 `detail` 是本仓的
 * 显式约定（`HarnessError(code, msg, detail)`），而 `cause` 可能是外部工具塞的。
 */
function causeOf(e: unknown): unknown {
  if (e instanceof HarnessError) return e.detail !== undefined ? e.detail : e.cause;
  if (e instanceof Error) return e.cause;
  return undefined;
}

function clip(s: string): string {
  return s.length <= MAX_DETAIL_CHARS ? s : `${s.slice(0, MAX_DETAIL_CHARS)}…（${s.length} 字符）`;
}

/** 循环引用的 `detail` 会让 `JSON.stringify` 抛 —— 那种情况下退回 `String` */
function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}
