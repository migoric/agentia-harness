/**
 * 把一段多语句 SQL 拆成单条。
 *
 * 为什么需要它：node-postgres 的 `pool.query('a; b')` 走 **simple query** 协议，
 * 一次可以跑多条；而 PGlite（以及多数走 prepared statement 的驱动）会拒绝
 * `cannot insert multiple commands into a prepared statement`。迁移脚本是同一份
 * 字符串要跑在两种驱动上的东西，所以拆句这件事只能由我们做。
 *
 * 不能直接 `sql.split(';')`：注释里、字符串字面量里、以及 `$$` 函数体里都有分号。
 * 这里做的是一个**够用的词法扫描**（引号、行注释、块注释、dollar-quote），不是完整
 * 的 SQL parser —— 它只需要比"我们自己的迁移脚本"更聪明一点。
 */
export function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let buf = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i] ?? '';
    const next = sql[i + 1] ?? '';

    // 行注释：整段保留（它属于下一条语句的上下文），扫到行尾
    if (ch === '-' && next === '-') {
      const end = sql.indexOf('\n', i);
      const stop = end === -1 ? sql.length : end + 1;
      buf += sql.slice(i, stop);
      i = stop;
      continue;
    }
    // 块注释（PG 支持嵌套，这里按单层处理；我们的迁移里没有嵌套）
    if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      const stop = end === -1 ? sql.length : end + 2;
      buf += sql.slice(i, stop);
      i = stop;
      continue;
    }
    // 单引号字符串：'' 是转义的单引号
    if (ch === "'") {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      buf += sql.slice(i, j);
      i = j;
      continue;
    }
    // 双引号标识符
    if (ch === '"') {
      const end = sql.indexOf('"', i + 1);
      const stop = end === -1 ? sql.length : end + 1;
      buf += sql.slice(i, stop);
      i = stop;
      continue;
    }
    // dollar-quote（$$ … $$ / $tag$ … $tag$）
    if (ch === '$') {
      const m = /^\$[A-Za-z_0-9]*\$/.exec(sql.slice(i));
      if (m !== null) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        const stop = end === -1 ? sql.length : end + tag.length;
        buf += sql.slice(i, stop);
        i = stop;
        continue;
      }
    }
    if (ch === ';') {
      pushIfMeaningful(out, buf);
      buf = '';
      i += 1;
      continue;
    }
    buf += ch;
    i += 1;
  }
  pushIfMeaningful(out, buf);
  return out;
}

/** 去掉"只有注释/空白"的尾巴，避免把空语句发给驱动 */
function pushIfMeaningful(out: string[], chunk: string): void {
  const stripped = chunk
    .replace(/--[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .trim();
  if (stripped !== '') out.push(chunk.trim());
}
