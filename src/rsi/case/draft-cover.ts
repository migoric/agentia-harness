import type { EvalCase } from '../../evals/types.js';
import { fingerprint } from '../../util/hash.js';

/**
 * 去重 —— 「这条判据是不是已经有人写过了」。
 *
 * 重复用例不是「多测一点」，而是**虚增留出集分母**：两把尺子量同一件事，统计功效
 * 看起来变高了，实际没有；更贵的是它会让人误以为「判据变多了」，于是放慢真正缺判据
 * 的那一类。
 *
 * 两条纪律，都是规则式的（刻意不引第二个模型做相似度判断，那会让「判据」变成
 * 「判官的判据」）：
 *
 * 1. **任务文本指纹**相同 ⇒ 已经有另一条用例在测同一个场景，起草是在造重复项；
 * 2. **断言集合**已经覆盖了草稿里的每一条 ⇒ 这次起草没有新增判别力。
 *
 * 只做精确比对，不做模糊相似：「看起来差不多」不是判据，而放宽到模糊之后，
 * 被误拒的那种「同场景不同断言」正是最有价值的一类。
 */

/**
 * 任务文本的指纹 —— 归一化到「同一件事」的粒度。
 *
 * 归一化只做三件不改变语义的事：NFKC（全角/半角）、把连续空白压成一个、去首尾空白。
 * **不**小写化、**不**去标点：中文用例里标点常常是语义的一部分（「要不要退？」与
 * 「要不要退。」在断言层面确实是两回事），而英文用例本来就该由人写成同一句。
 */
export function taskFingerprint(task: string): string {
  return fingerprint(task.normalize('NFKC').replace(/\s+/g, ' ').trim());
}

export interface Coverage {
  /** 已经覆盖同一场景的那条用例 */
  readonly case: string;
  readonly reason: string;
}

/**
 * 这条用例要测的场景，是否已经被**另一条**已有用例覆盖。
 *
 * 比对对象排除它自己：起草是在一条已存在的用例上长断言，与自身相同是必然的。
 * 只报第一条命中（按传入顺序），理由里点名它 —— 「已有 hold03 覆盖」比「重复了」
 * 有用得多，人可以直接去看那份断言该不该改。
 */
export function coveredBy(
  base: EvalCase,
  others: readonly EvalCase[],
  /**
   * 这一批里正在起草的用例名 —— 它们之间**不互相挡**。
   *
   * 理由很实际：e2e 与真实工程里都存在「同一段任务、两套断言」的用例（一条严、一条宽），
   * 它们本来就是同一场景的两个不同判据。若按「同任务即覆盖」处理，批一次会**全部**被拒，
   * 于是这个场景从此谁都起草不了 —— 一条正确但没用的规则。同一个场景是否重复，是
   * **判定集层面**的判断，不该由一次起草命令替它决定。
   */
  batch: readonly string[] = [],
): Coverage | undefined {
  const mine = taskFingerprint(base.task);
  const inBatch = new Set(batch);
  for (const other of others) {
    if (other.name === base.name) continue;
    if (inBatch.has(other.name)) continue;
    if (taskFingerprint(other.task) !== mine) continue;
    return {
      case: other.name,
      reason:
        `同一段任务文本已经由 ${other.name} 覆盖 —— 再起草一份等于把同一件事测两遍，` +
        '留出集的分母会虚增。要加深这条场景，直接改那份用例的断言（`rsi case draft` 不是它的入口）',
    };
  }
  return undefined;
}

/**
 * 草稿里**没有新增判别力**的那些行：已经一字不差地写在用例里了。
 *
 * 返回全部重复行（而不是只返回第一行），因为判据要的是「一条新的都没有」：
 * 4 条里重复 3 条、新增 1 条时，这次起草仍然有价值。
 */
export function alreadyAsserted(
  drafted: readonly string[],
  existing: Readonly<Record<string, readonly string[]>>,
): readonly string[] {
  const norm = (line: string): string => line.normalize('NFKC').replace(/\s+/g, ' ').trim();
  const have = new Set<string>();
  for (const [key, values] of Object.entries(existing)) {
    for (const v of values) have.add(norm(`${key}: ${v}`));
  }
  return drafted.filter((line) => have.has(norm(line)));
}
