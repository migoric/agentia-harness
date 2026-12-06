import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { evalCommand } from '../../src/cli/commands/patch.ts';
import { loadConfig } from '../../src/config/index.ts';
import { isHarnessError } from '../../src/errors.js';
import { applyCodePatch, revertLastCode } from '../../src/rsi/code/apply.ts';
import { parsePatch } from '../../src/rsi/code/diff.ts';
import { verifyInSandbox } from '../../src/rsi/code/sandbox.ts';
import { readJournal } from '../../src/rsi/record/journal.ts';

/**
 * L2 的四条承诺，每条都在这里被钉住：
 * 1. **验证零副作用** —— 沙箱里跑完，主树逐字未变（这是 RSI 敢试错的前提）；
 * 2. **不验证不落盘** —— verify 失败时 apply 必须拒绝；
 * 3. **不审批不落盘** —— 代码补丁不接受自动采纳；
 * 4. **回滚先验指纹** —— 落盘后有人动过，就拒绝自动回退。
 */

const FILE = 'calc.ts';
const ORIGINAL = 'export const sum = (a: number, b: number) => a + b;\n';

function git(dir: string, args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
}

/** 最小 git 工程：一次提交 + 一个可改的源文件 */
function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'harness-code-'));
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'harness@test']);
  git(dir, ['config', 'user.name', 'harness']);
  writeFileSync(join(dir, FILE), ORIGINAL, 'utf8');
  writeFileSync(join(dir, '.gitignore'), 'node_modules\n.workspace\n', 'utf8');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'init']);
  return dir;
}

/** 把 ORIGINAL 的那一行换成 `next` 的 diff */
function diffOf(next: string): string {
  return [
    `--- a/${FILE}`,
    `+++ b/${FILE}`,
    '@@ -1 +1 @@',
    `-${ORIGINAL.trimEnd()}`,
    `+${next.trimEnd()}`,
    '',
  ].join('\n');
}

const OK = ['node', '-e', 'process.exit(0)'];
const BAD = ['node', '-e', 'process.exit(3)'];
const HANG = ['node', '-e', 'setTimeout(() => {}, 5000)'];

describe('parsePatch —— 补丁通道的唯一边界检查', () => {
  it('剥掉 a/ b/ 前缀，记录文件清单', () => {
    const p = parsePatch(diffOf('export const sum = (a: number, b: number) => a + b + 1;'));
    assert.deepEqual(p.files, [FILE]);
    assert.ok(p.diff.endsWith('\n'), 'diff 必须以换行结尾，否则 git apply 会吃掉最后一行');
  });

  it('新增文件：/dev/null 那一侧不产生路径', () => {
    const p = parsePatch(
      ['--- /dev/null', '+++ b/new.ts', '@@ -0,0 +1 @@', '+export const x = 1;', ''].join('\n'),
    );
    assert.deepEqual(p.files, ['new.ts']);
  });

  it('空补丁 / 二进制 / 无 hunk / 路径逃逸 全部拒绝', () => {
    const bad: [string, RegExp][] = [
      ['   ', /空/],
      ['GIT binary patch\nliteral 3\nkcmZ?', /二进制/],
      ['--- a/x\n+++ b/x\n', /@@ hunk/],
      ['--- a/../../etc/passwd\n+++ b/../../etc/passwd\n@@ -1 +1 @@\n-a\n+b\n', /\.\./],
      ['--- /etc/passwd\n+++ /etc/passwd\n@@ -1 +1 @@\n-a\n+b\n', /绝对路径/],
    ];
    for (const [text, pattern] of bad) {
      assert.throws(
        () => parsePatch(text),
        (e) => isHarnessError(e) && e.code === 'code.invalid' && pattern.test(e.message),
        `应拒绝：${JSON.stringify(text.slice(0, 40))}`,
      );
    }
  });

  it('--- 之后没有 +++（diff 被截断）要报错，而不是当空操作', () => {
    assert.throws(
      () => parsePatch('--- a/x.ts\n@@ -1 +1 @@\n-a\n+b\n'),
      (e) => isHarnessError(e) && /不完整/.test(e.message),
    );
  });
});

describe('沙箱验证 —— 主树逐字不变', () => {
  it('验证通过时 ok=true，且主树文件没被碰过', async () => {
    const dir = repo();
    const patch = parsePatch(diffOf('export const sum = (a: number, b: number) => a + b + 1;'));
    const r = await verifyInSandbox({ repoRoot: dir, patch, command: OK, timeoutMs: 20_000 });

    assert.equal(r.verify.ok, true);
    assert.equal(r.verify.exitCode, 0);
    assert.equal(readFileSync(join(dir, FILE), 'utf8'), ORIGINAL, '验证阶段绝不能改主树');
    assert.equal(git(dir, ['status', '--porcelain', '--', FILE]).trim(), '');
  });

  it('验证失败时 ok=false 并带上退出码', async () => {
    const dir = repo();
    const patch = parsePatch(diffOf('export const sum = (a: number, b: number) => a + b + 1;'));
    const r = await verifyInSandbox({ repoRoot: dir, patch, command: BAD, timeoutMs: 20_000 });

    assert.equal(r.verify.ok, false);
    assert.equal(r.verify.exitCode, 3);
    assert.equal(readFileSync(join(dir, FILE), 'utf8'), ORIGINAL);
  });

  it('超时按失败记（timedOut，且没有退出码可以被误读成 0）', async () => {
    const dir = repo();
    const patch = parsePatch(diffOf('export const sum = (a: number, b: number) => a + b + 1;'));
    const r = await verifyInSandbox({ repoRoot: dir, patch, command: HANG, timeoutMs: 400 });

    assert.equal(r.verify.ok, false);
    assert.equal(r.verify.timedOut, true);
    assert.notEqual(r.verify.exitCode, 0);
  });

  it('补丁本身应用不上时立刻失败（不去跑验证命令）', async () => {
    const dir = repo();
    const stale = [
      `--- a/${FILE}`,
      `+++ b/${FILE}`,
      '@@ -1 +1 @@',
      '-export const sum = (a, b) => a + b;',
      '+export const sum = (a, b) => a + b + 1;',
      '',
    ].join('\n');
    const r = await verifyInSandbox({
      repoRoot: dir,
      patch: parsePatch(stale),
      command: OK,
      timeoutMs: 20_000,
    });

    assert.equal(r.verify.ok, false);
    assert.match(r.verify.outputTail, /补丁应用失败/);
  });

  it('沙箱能解析主仓的依赖（否则 npm test 必然假阴性）', async () => {
    const dir = repo();
    // 造一个「装了依赖」的仓库。这条测试守的是**沙箱位置**：放在仓库外面，
    // 依赖就解析不到，`npm test` 会在沙箱里以「模块找不到」失败 ——
    // 而那与补丁对错无关，假阴性比假阳性更浪费时间
    execFileSync('mkdir', ['-p', join(dir, 'node_modules', 'tiny-lib')]);
    writeFileSync(
      join(dir, 'node_modules', 'tiny-lib', 'index.js'),
      'module.exports = 42;\n',
      'utf8',
    );
    const patch = parsePatch(diffOf('export const sum = (a: number, b: number) => a + b + 1;'));
    const r = await verifyInSandbox({
      repoRoot: dir,
      patch,
      command: ['node', '-e', "require('tiny-lib')"],
      timeoutMs: 20_000,
    });

    assert.equal(r.verify.ok, true, `沙箱里解析不到主仓依赖：${r.verify.outputTail}`);
  });

  it('沙箱用完就删（不留 worktree 记录）', async () => {
    const dir = repo();
    const patch = parsePatch(diffOf('export const sum = (a: number, b: number) => a + b + 1;'));
    const r = await verifyInSandbox({ repoRoot: dir, patch, command: OK, timeoutMs: 20_000 });

    const list = git(dir, ['worktree', 'list', '--porcelain']);
    assert.ok(!list.includes(r.sandbox), `worktree 未清理：\n${list}`);
    assert.equal(r.cleanup, undefined, '清干净了就不该有这一项');
  });

  it('清理失败不静默：原因随结果回来，并说清目录留在哪儿', async () => {
    const dir = repo();
    const patch = parsePatch(diffOf('export const sum = (a: number, b: number) => a + b + 1;'));
    // 让验证命令把沙箱根目录设成只读 —— `git worktree remove` 删不掉里面的文件。
    // 这是真机上最接近的形态（权限、被占用、父目录只读），而且它**只有清理这一环**
    // 会失败：验证本身退出码 0，于是不修的话就是一次「全绿但磁盘在漏」。
    const r = await verifyInSandbox({
      repoRoot: dir,
      patch,
      command: ['node', '-e', "require('node:fs').chmodSync('.', 0o500)"],
      timeoutMs: 20_000,
    });

    try {
      assert.equal(r.verify.ok, true, `验证本身应当通过：${r.verify.outputTail}`);
      assert.ok(r.cleanup !== undefined, '清理失败必须带原因 —— 静默等于没写');
      assert.ok(
        r.cleanup.includes(r.sandbox),
        `得说清沙箱留在哪儿（人才能手动收拾）：${r.cleanup}`,
      );
    } finally {
      chmodSync(r.sandbox, 0o700);
      rmSync(r.sandbox, { recursive: true, force: true });
      execFileSync('git', ['-C', dir, 'worktree', 'prune'], { encoding: 'utf8' });
    }
  });
});

describe('落盘与回滚', () => {
  it('没审批 ⇒ 拒绝；验证没过 ⇒ 拒绝（两种拒绝分得开）', async () => {
    const dir = repo();
    const config = loadConfig(dir);
    const patch = parsePatch(diffOf('export const sum = (a: number, b: number) => a + b + 1;'));
    const pass = await verifyInSandbox({ repoRoot: dir, patch, command: OK, timeoutMs: 20_000 });
    const fail = await verifyInSandbox({ repoRoot: dir, patch, command: BAD, timeoutMs: 20_000 });

    assert.throws(
      () =>
        applyCodePatch({
          config,
          patch,
          verify: pass.verify,
          sandbox: pass.sandbox,
          approved: false,
        }),
      (e) => isHarnessError(e) && e.code === 'code.unapproved',
    );
    assert.throws(
      () =>
        applyCodePatch({
          config,
          patch,
          verify: fail.verify,
          sandbox: fail.sandbox,
          approved: true,
        }),
      (e) => isHarnessError(e) && e.code === 'code.verify_failed',
    );
    assert.equal(readFileSync(join(dir, FILE), 'utf8'), ORIGINAL, '两条拒绝路径都不能改文件');
  });

  it('验证结果绑在 diff 上：拿 A 的 PASS 给 B 落盘 ⇒ 拒', async () => {
    const dir = repo();
    const config = loadConfig(dir);
    // 两个补丁改同一行、目标不同：A 验过，B 从来没进过沙箱
    const a = parsePatch(diffOf('export const sum = (a: number, b: number) => a + b + 1;'));
    const b = parsePatch(diffOf('export const sum = (a: number, b: number) => a + b + 2;'));
    const r = await verifyInSandbox({ repoRoot: dir, patch: a, command: OK, timeoutMs: 20_000 });

    assert.equal(r.verify.ok, true);
    assert.ok(r.verify.diffHash !== undefined, '沙箱必须说清验的是哪个 diff');

    assert.throws(
      () =>
        applyCodePatch({
          config,
          patch: b,
          verify: r.verify,
          sandbox: r.sandbox,
          approved: true,
        }),
      (e) => isHarnessError(e) && e.code === 'code.invalid' && /不是这个补丁/.test(e.message),
    );
    assert.equal(readFileSync(join(dir, FILE), 'utf8'), ORIGINAL, '拒绝时主树必须没动');

    // 换回 A 就能落盘：拦的是「张冠李戴」，不是「这份验证用过了」
    applyCodePatch({ config, patch: a, verify: r.verify, sandbox: r.sandbox, approved: true });
    assert.equal(
      readFileSync(join(dir, FILE), 'utf8'),
      'export const sum = (a: number, b: number) => a + b + 1;\n',
    );
  });

  it('审批后落盘：文件变了、journal 有逐文件指纹、回滚能逐字恢复', async () => {
    const dir = repo();
    const config = loadConfig(dir);
    const next = 'export const sum = (a: number, b: number) => a + b + 1;';
    const patch = parsePatch(diffOf(next));
    const r = await verifyInSandbox({ repoRoot: dir, patch, command: OK, timeoutMs: 20_000 });
    const entry = applyCodePatch({
      config,
      patch,
      verify: r.verify,
      sandbox: r.sandbox,
      approved: true,
    });

    assert.equal(readFileSync(join(dir, FILE), 'utf8'), `${next}\n`);
    assert.equal(entry.kind, 'code');
    assert.equal(entry.code?.files[0]?.path, FILE);
    assert.notEqual(entry.code?.files[0]?.before, entry.code?.files[0]?.after);

    const back = revertLastCode(config);
    assert.deepEqual(back.files, [FILE]);
    assert.equal(readFileSync(join(dir, FILE), 'utf8'), ORIGINAL, '回滚必须逐字恢复');
    assert.equal(readJournal(config).filter((e) => e.kind === 'code').length, 2);
  });

  it('目标文件有未提交改动 ⇒ 拒绝落盘（不把别人的修改混进去）', async () => {
    const dir = repo();
    const config = loadConfig(dir);
    const patch = parsePatch(diffOf('export const sum = (a: number, b: number) => a + b + 1;'));
    const r = await verifyInSandbox({ repoRoot: dir, patch, command: OK, timeoutMs: 20_000 });
    // 改动写在文件末尾：不碰 hunk 的上下文，`git apply` 自己不会失败 ——
    // 只有「目标文件必须干净」这道检查能拦住它
    const dirty = `${ORIGINAL}// 本地未提交的改动\n`;
    writeFileSync(join(dir, FILE), dirty, 'utf8');

    assert.throws(
      () => applyCodePatch({ config, patch, verify: r.verify, sandbox: r.sandbox, approved: true }),
      (e) => isHarnessError(e) && e.code === 'code.conflict' && /未提交的改动/.test(e.message),
      '有本地改动时必须在落盘前拒绝，而不是让 git apply 撞上去',
    );
    assert.equal(readFileSync(join(dir, FILE), 'utf8'), dirty);
  });

  it('落盘之后有人手改 ⇒ 回滚拒绝（先验指纹）', async () => {
    const dir = repo();
    const config = loadConfig(dir);
    const next = 'export const sum = (a: number, b: number) => a + b + 1;';
    const patch = parsePatch(diffOf(next));
    const r = await verifyInSandbox({ repoRoot: dir, patch, command: OK, timeoutMs: 20_000 });
    applyCodePatch({ config, patch, verify: r.verify, sandbox: r.sandbox, approved: true });

    const edited = `${next}\n// 顺手加的一行\n`;
    writeFileSync(join(dir, FILE), edited, 'utf8');
    assert.throws(
      () => revertLastCode(config),
      (e) => isHarnessError(e) && e.code === 'code.conflict' && /被改动过/.test(e.message),
      '必须先验指纹再动手；靠 git apply -R 失败兜底等于让文件已经被改过一半',
    );
    assert.equal(
      readFileSync(join(dir, FILE), 'utf8'),
      edited,
      '拒绝时文件必须原样不动 —— 反向应用跑了一半是最坏的结果',
    );
  });

  it('回滚条目带作废标记；二次回滚报「没有可回滚」而不是撞指纹', async () => {
    const dir = repo();
    const config = loadConfig(dir);
    const patch = parsePatch(diffOf('export const sum = (a: number, b: number) => a + b + 1;'));
    const r = await verifyInSandbox({ repoRoot: dir, patch, command: OK, timeoutMs: 20_000 });
    applyCodePatch({ config, patch, verify: r.verify, sandbox: r.sandbox, approved: true });

    const back = revertLastCode(config);
    assert.equal(
      back.entry.reverted,
      true,
      '回滚条目必须带作废标记 —— 它是 liveAccepted 的判据之一',
    );

    assert.throws(
      () => revertLastCode(config),
      (e) => isHarnessError(e) && e.code === 'rsi.no_signal' && /没有可回滚/.test(e.message),
      '已回滚的补丁不能再退 —— 修复前这里会撞指纹校验报「落盘后被改动过」',
    );
    assert.equal(readFileSync(join(dir, FILE), 'utf8'), ORIGINAL, '拒绝二次回滚时文件必须原样不动');
  });

  it('新增文件的补丁：落盘后文件在，回滚后文件消失（before = null 的路径）', async () => {
    const dir = repo();
    const config = loadConfig(dir);
    const added = [
      '--- /dev/null',
      '+++ b/extra.ts',
      '@@ -0,0 +1 @@',
      '+export const x = 1;',
      '',
    ].join('\n');
    const patch = parsePatch(added);
    const r = await verifyInSandbox({ repoRoot: dir, patch, command: OK, timeoutMs: 20_000 });
    const entry = applyCodePatch({
      config,
      patch,
      verify: r.verify,
      sandbox: r.sandbox,
      approved: true,
    });

    assert.equal(entry.code?.files[0]?.before, null, '新增文件的 before 必须是 null，不是空串');
    assert.equal(readFileSync(join(dir, 'extra.ts'), 'utf8'), 'export const x = 1;\n');

    revertLastCode(config);
    assert.throws(() => readFileSync(join(dir, 'extra.ts'), 'utf8'), /ENOENT/);
  });
});

describe('L2 的评测门（patch --eval）', () => {
  /**
   * 这一条补的是 L2 与闭环之间缺的那一环：`patch` 原来只跑单测，于是
   * 「这个代码补丁值得采纳吗」与 harness 的评测集**毫无关系**。
   * 单测保证「没弄坏代码」，评测保证「agent 在真实用例上没变差」—— 两件事。
   */
  it('验证命令跑的是沙箱里这棵树的 harness eval，报告写到沙箱外', () => {
    const cmd = evalCommand('/tmp/l2/report.json');
    assert.equal(cmd[0], process.execPath, '必须用当前这个 node：别的版本会让失败无法归因');
    assert.equal(cmd[1], '--import');
    assert.ok(
      cmd[2]?.startsWith('file://') === true || cmd[2] === 'tsx',
      'tsx 必须按绝对 URL 解析：裸名会按 cwd（= 沙箱）解析，那里没有 node_modules',
    );
    assert.ok(
      cmd[3]?.startsWith('/') === true,
      '入口必须是**当前这份** harness 的绝对路径：沙箱是被打补丁的仓库，它不一定有 src/cli.ts',
    );
    assert.ok(
      cmd[3]?.endsWith(join('src', 'cli.ts')) === true,
      '源码优先：跑 dist 会让「改完源码再验证」验到一份过期的构建产物',
    );
    assert.deepEqual(cmd.slice(4), ['eval', '--save', '/tmp/l2/report.json']);
    const report = cmd.at(-1) ?? '';
    assert.ok(
      report.startsWith('/') && !report.includes('.workspace'),
      '报告必须写在沙箱外：沙箱验证完会整体删除',
    );
  });
});

describe('补丁通道的边界：删除 / 重命名 / 路径前缀（2026-12-06 评审）', () => {
  /**
   * 这三条的来历是真机评审：`AGENTS.md` 说「删除文件在 `parsePatch` 一律拒绝」，
   * 而实现里 `parsePatch` 放行、真正的拒绝在 `apply.ts` 取 after 指纹时 ——
   * 那时 `git apply` **已经把主树文件删了**，journal 没写、也没有回滚路径。
   * 同一个根的第二种形态更安静：`files` 清单只剥 `a/`·`b/` 前缀，而 `git apply -p1`
   * 剥**任意**首段，于是干净检查与指纹查的文件和实际写的文件不是同一个。
   */

  const DELETE = [
    '--- a/calc.ts',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-export const a = 1;',
    '',
  ].join('\n');

  it('删除补丁在解析期就拒（不能等到落盘后）', () => {
    assert.throws(
      () => parsePatch(DELETE),
      (e) => isHarnessError(e) && e.code === 'code.invalid' && /删除/.test(e.message),
    );
  });

  it('重命名的两种写法都拒：路径不同、以及 rename from 头', () => {
    const renameByPaths = [
      '--- a/old.ts',
      '+++ b/new.ts',
      '@@ -1 +1 @@',
      '-export const a = 1;',
      '+export const a = 2;',
      '',
    ].join('\n');
    const renameByHeader = [
      'diff --git a/old.ts b/new.ts',
      'rename from old.ts',
      'rename to new.ts',
      '@@ -1 +1 @@',
      '-export const a = 1;',
      '+export const a = 2;',
      '',
    ].join('\n');
    for (const text of [renameByPaths, renameByHeader]) {
      assert.throws(
        () => parsePatch(text),
        (e) =>
          isHarnessError(e) &&
          e.code === 'code.invalid' &&
          /重命名|复制|不同的路径/.test(e.message),
        `应拒绝：${text.split('\n')[0]}`,
      );
    }
  });

  it('非 a/ b/ 前缀拒（否则 git apply 会剥掉首段、写到另一个路径）', () => {
    const text = [
      '--- old/calc.ts',
      '+++ new/calc.ts',
      '@@ -1 +1 @@',
      '-export const a = 1;',
      '+export const a = 2;',
      '',
    ].join('\n');
    assert.throws(
      () => parsePatch(text),
      (e) => isHarnessError(e) && e.code === 'code.invalid' && /前缀/.test(e.message),
    );
  });

  it('C 引号路径拒（不解引号，硬解等于猜）', () => {
    const text = ['--- "a/x\\t.ts"', '+++ "b/x\\t.ts"', '@@ -1 +1 @@', '-a', '+b', ''].join('\n');
    assert.throws(
      () => parsePatch(text),
      (e) => isHarnessError(e) && e.code === 'code.invalid' && /C 引号/.test(e.message),
    );
  });

  it('库层手工拼的删除补丁：拒绝，且主树文件一个字节都没动', async () => {
    const dir = repo();
    const config = loadConfig(dir);
    writeFileSync(join(dir, 'gone.ts'), 'export const gone = 1;\n', 'utf8');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-qm', 'add gone']);

    const diff = [
      '--- a/gone.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-export const gone = 1;',
      '',
    ].join('\n');
    // 绕过 parsePatch：这正是「库调用方不受 CLI 约束」的场景
    assert.throws(
      () =>
        applyCodePatch({
          config,
          patch: { diff, files: ['gone.ts'] },
          verify: {
            ok: true,
            exitCode: 0,
            timedOut: false,
            durationMs: 1,
            command: OK,
            outputTail: '',
          },
          sandbox: join(dir, '.workspace', 'sandbox', 'x'),
          approved: true,
        }),
      (e) => isHarnessError(e) && e.code === 'code.invalid' && /删除/.test(e.message),
    );
    assert.equal(readFileSync(join(dir, 'gone.ts'), 'utf8'), 'export const gone = 1;\n');
  });

  it('清单与补丁头不一致时拒绝（干净检查不能查错文件）', async () => {
    const dir = repo();
    const config = loadConfig(dir);
    const patch = parsePatch(diffOf('export const sum = (a: number, b: number) => a + b + 1;'));
    assert.throws(
      () =>
        applyCodePatch({
          config,
          patch: { diff: patch.diff, files: ['someone-else.ts'] },
          verify: {
            ok: true,
            exitCode: 0,
            timedOut: false,
            durationMs: 1,
            command: OK,
            outputTail: '',
          },
          sandbox: join(dir, '.workspace', 'sandbox', 'x'),
          approved: true,
        }),
      (e) => isHarnessError(e) && e.code === 'code.invalid' && /不一致/.test(e.message),
    );
    assert.equal(readFileSync(join(dir, FILE), 'utf8'), ORIGINAL, '拒绝时主树必须没动');
  });
});
