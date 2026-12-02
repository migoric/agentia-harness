/**
 * 落盘的两个原语：**整份原子写**与**追加一行并 fsync**。
 *
 * 为什么住在 `util/` 而不是 `rsi/record/journal.ts`：这两个原语与「账本」没有任何
 * 关系。此前 `atomicWrite` 挂在 journal 上，于是 `detect/evidence.ts` 想原子写一个
 * 索引文件、`accept/approval.ts` 想原子写一条待批记录，都必须先 import 一个叫
 * 「journal」的领域模块 —— 方向合法（它们的 rank 更高），但语义错位：读者会以为
 * 这两件事与账本耦合，下一个人就会开始往 journal 里加「顺手也能用」的东西。
 *
 * `util/` 的守卫是「只依赖 util」，而这里只用 `node:fs` / `node:path` / `node:crypto`，
 * 完全合法，且立刻对所有层可用。
 */

import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, openSync, renameSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * tmp + rename：写到一半崩了不会留下半个文件。
 *
 * 三个细节都踩过或差点踩过：
 *
 * 1. **tmp 名唯一**。此前是 `${path}.rsi-tmp` 固定名 —— 两个进程（常驻 worker 与
 *    人手一次 `rsi accept`）同时写同一个目标时会共用同一个 tmp，A 的 rename 可能
 *    搬走 B 还没写完的内容，或者 B 的写入在 A 的 rename 之后落地成一个孤儿。
 *    唯一名让「同时写」退化成「后写的赢」，而不是「内容串台」。
 * 2. **写完 fsync 文件本身**。rename 只保证目录项原子，不保证数据块已经落盘；
 *    ext4 的延迟分配下，掉电后 rename 成功而内容全零是真实存在的。资产有 git 兜底，
 *    但 journal / cycles / stops 没有 —— 那恰好是 RSI 唯一的审计依据。
 * 3. **rename 之后 fsync 目录**，否则「文件名指向新 inode」这件事本身可能没落盘。
 *
 * 代价是每个原子写多两次系统调用。RSI 的写入频率是「每轮几次」，不是热路径。
 */
export function atomicWrite(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'w');
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  fsyncDir(dirname(path));
}

/**
 * 追加一行并 `fsync`。
 *
 * `appendFileSync` 把正确性交给了「进程正常退出」，而 RSI 的常态恰恰是**被 kill**：
 * 常驻 worker 被 OOM 杀、容器重启、CI 超时。没 fsync 的追加在掉电/崩溃后可能整条消失，
 * 而它记录的正是「我改了这个资产」—— 资产已经改了，账本却没有这一条，回滚与账本
 * 从此对不上。一次采纳一条 fsync，成本可以忽略。
 *
 * 用 `O_APPEND` 而不是读改写：两个进程同时追加时，各自的整行不会互相截断
 * （锁会挡住并发写，但 journal 是唯一线索，值得再独立成立一次）。
 */
export function appendDurable(path: string, line: string): void {
  const fd = openSync(path, 'a');
  try {
    writeSync(fd, line);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * 目录 `fsync` —— 让 rename 本身也落到盘上。
 *
 * 只在 POSIX 有意义（Windows 打不开目录），所以失败一律忽略：那里没有这个语义，
 * 而不是出错了。
 */
function fsyncDir(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, 'r');
    fsyncSync(fd);
  } catch {
    // 见上：不是所有平台都允许对目录 fsync
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // 关不掉一个只读目录句柄不影响已经落盘的 rename
      }
    }
  }
}
