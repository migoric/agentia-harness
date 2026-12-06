import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { COMMAND_FLAGS } from '../../src/cli/flag-spec.js';

/**
 * `docs/cli.md` ↔ 旗标白名单：两边的命令与参数名必须对得上。
 *
 * 为什么值得一条守卫：README 把 cli.md 称作「全量参数」，而它此前**缺整条命令**
 * （`history` / `balance` / `db` 一次都没出现）与十来个 flag。这类缺口的症状是
 * 「文档里查不到 → 人以为没有这个能力」，而代码那边一切正常 —— 没人会为此开 issue。
 * server 侧的 `tests/server/routes.test.ts` 钉的是同一件事（路由表 ↔ openapi），
 * 这里补的是 CLI 文档面。
 *
 * 反向也查：文档里出现的每个 `harness <命令>` 都必须在白名单里。
 * 那条曾经真的存在 —— `storage.md` 现在时宣称 `harness db rebuild`，而它从未实现。
 * 文档写了、实现没有，比缺文档贵：它会让下一个人去找一个不存在的入口。
 */

const DOC = readFileSync(join(import.meta.dirname, '..', '..', 'docs', 'cli.md'), 'utf8');

interface Entry {
  readonly cmd: string;
  /** 这条命令下面缩进写的参数行（含命令自己那一行） */
  readonly text: string;
}

/** 把文档切成「以 `harness <命令>` 开头的一段」；缩进行归属上一段 */
function entries(doc: string): Entry[] {
  const out: Entry[] = [];
  let current: { cmd: string; lines: string[] } | undefined;
  for (const line of doc.split('\n')) {
    const hit = /^harness ([a-z]+)\b/.exec(line);
    if (hit !== null) {
      if (current !== undefined) out.push({ cmd: current.cmd, text: current.lines.join('\n') });
      // 反引号包住的命令（`harness eval --remote ...`）在正文里，不算文档条目
      current = line.startsWith('`') ? undefined : { cmd: hit[1] ?? '', lines: [line] };
      continue;
    }
    if (current === undefined) continue;
    if (line.startsWith('  ')) {
      current.lines.push(line);
      continue;
    }
    // 顶格的非空行 = 段落结束（空行不算结束：参数块之间常有空行）
    if (line.trim() !== '') {
      out.push({ cmd: current.cmd, text: current.lines.join('\n') });
      current = undefined;
    }
  }
  if (current !== undefined) out.push({ cmd: current.cmd, text: current.lines.join('\n') });
  return out;
}

const ENTRIES = entries(DOC);

function blockOf(cmd: string): string {
  const own = ENTRIES.filter((e) => e.cmd === cmd).map((e) => e.text);
  return own.join('\n');
}

describe('docs/cli.md 与白名单一致', () => {
  it('每条白名单命令都在文档里有条目', () => {
    const missing = Object.keys(COMMAND_FLAGS).filter((cmd) => blockOf(cmd) === '');
    assert.deepEqual(missing, [], `docs/cli.md 缺这些命令：${missing.join(', ')}`);
  });

  it('文档里的每个 `harness <命令>` 都在白名单里（写了就得有）', () => {
    const known = new Set<string>([...Object.keys(COMMAND_FLAGS), '__help']);
    const unknown = [...new Set(ENTRIES.map((e) => e.cmd))].filter((c) => !known.has(c));
    assert.deepEqual(
      unknown,
      [],
      `docs/cli.md 写了白名单里没有的命令：${unknown.join(', ')} —— ` +
        '要么实现它，要么从文档里删掉（写了但没有比缺文档贵）',
    );
  });

  it('每个命令的每个 flag 都写在自己的条目里', () => {
    const missing: string[] = [];
    for (const [cmd, flags] of Object.entries(COMMAND_FLAGS)) {
      const block = blockOf(cmd);
      for (const flag of flags) {
        // 按边界匹配，不用 includes：`--no-promote` 是 `--no-promotex` 的子串，
        // 而后者是一个拼错的参数 —— 子串判定会让「拼错」也通过守卫
        if (!new RegExp(`--${flag}(?![\\w-])`).test(block)) missing.push(`${cmd} --${flag}`);
      }
    }
    assert.deepEqual(
      missing,
      [],
      `docs/cli.md 没写这些参数：\n  ${missing.join('\n  ')}\n` +
        '（README 把这份文档称作「全量参数」，缺了就等于那个能力不存在）',
    );
  });
});
