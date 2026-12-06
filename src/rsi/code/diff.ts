import { HarnessError } from '../../errors.js';
import type { CodePatch } from './types.js';

/**
 * 解析并**先**校验 unified diff。
 *
 * 为什么校验放在跑 git 之前：`git apply` 会老老实实按路径写文件，而路径来自
 * diff 文本 —— 一段 `../../.ssh/authorized_keys` 的补丁在沙箱里能过、在主树里就是
 * 任意写。这不是「多做一层防御」，是补丁通道**唯一**的边界检查点。
 *
 * 拒绝清单（每条都对应一种真实的坏输入）：
 * - 绝对路径 / 带 `..` 的路径 —— 逃出仓库；
 * - `GIT binary patch` 与 `Binary files ... differ` —— 二进制补丁的语义（base85 块）
 *   不在本层的校验能力内，静默放过等于让「验证过的补丁」与「落盘的补丁」不同；
 * - 没有任何 `@@` hunk —— 那只是一段没有改动的文本，落盘是空操作却会记一条采纳；
 * - `---`/`+++` 不对齐（少一边）—— 说明 diff 被截断，应用到一半是最坏的结果；
 * - **删除文件**（`+++ /dev/null`）—— 回滚会变成「凭空造回一个文件」（见 `assertNoDeletion`）；
 * - **重命名 / 复制**（`rename from`/`copy from`，或 `---` 与 `+++` 路径不同）——
 *   旧路径的消失不会进账本：`files` 只记得到新路径，回滚时指纹校验够不着它；
 * - **路径前缀不是 `a/` / `b/`** —— `git apply` 缺省 `-p1` 会剥掉**任意**首段，而本层
 *   只能按字面记账。两者一旦分叉，干净检查与前后指纹查的就不是 git 真正写的那个文件
 *   （`diff -ru old/ new/` 的原生输出正是这个形状：`--- old/x.ts` 会被 git 写成 `x.ts`）；
 * - **C 引号路径**（`"a/x\t.ts"`）—— 带转义的路径我们不解引号，硬解等于猜。
 */
export function parsePatch(input: string): CodePatch {
  const text = input.trim();
  if (text === '') {
    throw new HarnessError('code.invalid', '补丁是空的');
  }
  if (/^GIT binary patch$/m.test(text) || /^Binary files .* differ$/m.test(text)) {
    throw new HarnessError('code.invalid', '不支持二进制补丁 —— 本层只处理文本 diff');
  }
  if (!/^@@ /m.test(text)) {
    throw new HarnessError('code.invalid', '补丁里没有任何 @@ hunk —— 没有实际改动');
  }
  // 删除必须在这里拒：等到落盘时才拒，文件已经被删了（apply.ts 的 after 指纹才看得见）
  assertNoDeletion(text);

  const lines = text.split('\n');
  const files: string[] = [];
  /** `undefined` = 还没见到 `---`；`null` = 那一侧是 `/dev/null`（新增文件） */
  let minus: string | null | undefined;
  for (const line of lines) {
    for (const tag of ['rename from ', 'rename to ', 'copy from ', 'copy to ']) {
      if (line.startsWith(tag)) {
        throw new HarnessError(
          'code.invalid',
          '不支持重命名 / 复制的补丁 —— 旧路径的消失不进账本，回滚会留下半个结果' +
            '（L2 只做增量改，见 docs/operations.md）',
        );
      }
    }
    if (line.startsWith('--- ')) {
      minus = patchPath(line.slice(4), '---');
      continue;
    }
    if (!line.startsWith('+++ ')) continue;
    const plus = patchPath(line.slice(4), '+++');
    const before = minus;
    minus = undefined;
    if (before === undefined) {
      throw new HarnessError('code.invalid', '补丁里有 +++ 行但对不上 --- 行（diff 被截断？）');
    }
    if (plus === null) {
      // 删除已在 `assertNoDeletion` 拦下；能走到这里只剩「两边都是 /dev/null」这种畸形块
      throw new HarnessError('code.invalid', '补丁里有个文件块两边都是 /dev/null');
    }
    if (before !== null && before !== plus) {
      throw new HarnessError(
        'code.invalid',
        `补丁改的是两个不同的路径（--- ${before} / +++ ${plus}）—— ` +
          '重命名与复制不在本层支持范围内',
      );
    }
    if (!files.includes(plus)) files.push(plus);
  }

  if (minus !== undefined) {
    throw new HarnessError(
      'code.invalid',
      `补丁在 ${describePath(minus)} 的 --- 行之后结束 —— 文件块不完整`,
    );
  }
  if (files.length === 0) {
    throw new HarnessError('code.invalid', '补丁里没有可识别的文件（缺 ---/+++ 头）');
  }
  return { diff: text.endsWith('\n') ? text : `${text}\n`, files };
}

/**
 * 补丁里有没有「删除文件」那一侧（`+++ /dev/null`）。
 *
 * 为什么单独抽成一句而不是并进循环：这句判据要独立可读 —— 它对应 AGENTS 里「删除文件
 * 一律拒绝」那条边界，解析期（这里）与落盘前（`apply.ts` 用 `parsePatch` 整份复核）
 * 用的必须是**同一句话**。库调用方可以绕过 `parsePatch` 手工拼一个 `CodePatch`，那时
 * 若只在解析层拦，落盘会先把文件删掉、再在取 after 指纹时抛错 —— 而「拒绝发生时文件
 * 已经被动了」正好是 L2 那条不变量（测试要断言拒绝时文件没被动过）明文禁止的形状。
 */
function assertNoDeletion(diff: string): void {
  for (const line of diff.split('\n')) {
    if (!line.startsWith('+++ ')) continue;
    const path = splitPath(line.slice(4));
    if (path === null) {
      throw new HarnessError(
        'code.invalid',
        '补丁删除了文件 —— 本层不支持删除（回滚会变成凭空造回一个文件）',
      );
    }
  }
}

/** `a/src/x.ts\t2026-01-01` → `src/x.ts`；`/dev/null` → null（新增文件的那一侧） */
function patchPath(raw: string, tag: string): string | null {
  const path = splitPath(raw);
  if (path === '') {
    throw new HarnessError('code.invalid', `${tag} 行没有路径`);
  }
  if (path === null) return null;
  // 先判逃逸：绝对路径与 `..` 是比「前缀不对」严重得多的一句话，人要先看到它
  assertSafePath(path, tag);
  // git 的默认前缀就是 a/ 与 b/；别的首段会被 `git apply -p1` 当成分隔符剥掉，
  // 于是「账本记的路径」与「真正写的路径」分叉（见文件头注最后两条）
  const want = tag === '---' ? 'a/' : 'b/';
  if (!path.startsWith(want)) {
    throw new HarnessError(
      'code.invalid',
      `${tag} 的路径 "${path}" 不是 ${want} 前缀 —— 只接受 git 默认前缀（a/ 与 b/）。` +
        '`diff -u` / `diff -ru` / `git diff --no-prefix` 的输出请先加前缀，' +
        '否则 git apply 会剥掉首段、写到另一个路径上',
    );
  }
  return path.slice(2);
}

/** 取 `---`/`+++` 行里的路径：去掉可选的时间戳，`/dev/null` 归一成 null */
function splitPath(raw: string): string | null {
  // 时间戳是可选的，用 tab 分隔；空格在路径里是合法的，不能按空白切
  const path = raw.split('\t')[0]?.trim() ?? '';
  if (path === '/dev/null') return null;
  if (path.startsWith('"')) {
    throw new HarnessError(
      'code.invalid',
      `路径用了 C 引号（${path}）—— 带转义的路径本层不解引号，请用 -z 或重命名后重生成`,
    );
  }
  return path;
}

function describePath(path: string | null): string {
  return path === null ? '/dev/null' : `"${path}"`;
}

function assertSafePath(path: string, tag: string): void {
  if (path.startsWith('/') || /^[a-zA-Z]:/.test(path)) {
    throw new HarnessError('code.invalid', `${tag} 用了绝对路径 "${path}" —— 只接受仓库相对路径`);
  }
  if (path.split('/').includes('..')) {
    throw new HarnessError('code.invalid', `${tag} 路径含 ".."（"${path}"）—— 会逃出仓库`);
  }
  if (path.includes('\\')) {
    throw new HarnessError('code.invalid', `${tag} 路径含反斜杠（"${path}"）`);
  }
}
