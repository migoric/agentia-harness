/**
 * 提示词在网线上的两件事：**写过去**，以及**确认它真的生效了**。
 *
 * 从 `remote.ts` 拆出来有两个理由，都不是为了好看：
 *
 * ① 那个文件已经顶到行数守卫（一轮改动就超 400 行）。这组函数与 `RemoteStager` 的
 *    状态（锁、pending、重载计数）无关，只依赖「能发请求」和「远端配置」，是干净的切口。
 * ② 它们是「远程 staging 真假」的判据本身。单独一个模块意味着：读这段的人不必同时
 *    读预检、推送、崩溃回收，也能判断候选到底有没有上线。
 *
 * 背景（这组代码存在的唯一原因）：早期只做「写本地映射文件 + 重载」，隐含前提是
 * harness 与服务共享文件系统。跨机部署下这个前提不成立 —— 服务重读的是它自己那份
 * 没被改过的文件，重载返回 200，候选从未上线。于是验证测的是旧提示词，涨点是噪声，
 * 而账本上写着「已采纳」。正文必须从网线过去，且必须核对服务报的 digest。
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { RemoteConfig } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import { type RemoteCallInit, RemoteStatusError } from './remote-call.js';

/** 发请求的能力 —— `RemoteStager` 把它自己的 `#call` 包一层传进来 */
export interface PromptWire {
  readonly remote: RemoteConfig;
  call<T>(path: string, init: RemoteCallInit): Promise<T>;
  /** GET 预检的重试次数（读是幂等的，值得重试） */
  readonly retries: number;
}

/**
 * 正文的指纹，与服务侧 `prompt-file.ts` 的 `digest` **必须是同一个算法**
 * （sha256(trim(body)) 前 12 位）。两边不一致的后果很讨厌：预检会一直报「本地与远端
 * 不一致」，于是这个功能看起来永远没配好。所以两边各有一个固定向量测试。
 */
export function bodyDigest(text: string): string {
  return createHash('sha256').update(text.trim()).digest('hex').slice(0, 12);
}

/** 从环境取远程凭据；缺了就报错，且报的是「该设置哪个变量」 */
export function remoteToken(remote: RemoteConfig, env: NodeJS.ProcessEnv = process.env): string {
  const token = env[remote.tokenEnv];
  if (token === undefined || token.trim() === '') {
    throw new HarnessError(
      'config.invalid',
      `远程需要凭据：设置环境变量 ${remote.tokenEnv}（服务端一把带 admin 角色的 key）。` +
        '不放在配置里是刻意的 —— 配置文件会进仓库',
    );
  }
  return token.trim();
}

/** `agent:main` → `main` */
export function agentOf(target: string): string {
  return target.startsWith('agent:') ? target.slice('agent:'.length) : target;
}

/** `GET /admin/prompts` 的响应里我们关心的那一半 */
export interface PromptsResponse {
  readonly agents?: ReadonlyArray<{ agent?: string; prompt?: { digest?: string } }>;
}

/**
 * 把正文写进**服务自己读的那个文件**（`PUT /admin/prompts/:agent`）。
 *
 * 404 单独解释：它表示服务端还没有这个接口（版本太老）。此时不该退化成「写本地那份
 * 文件」，因为那条路跨机时必然静默失效 —— 给一句「去升级服务」比给一个假成功有用。
 */
export async function putPrompt(wire: PromptWire, target: string, text: string): Promise<void> {
  const path = `${wire.remote.promptsPath.replace(/\/+$/, '')}/${encodeURIComponent(agentOf(target))}${variantQuery(wire.remote)}`;
  try {
    await wire.call<{ ok?: boolean }>(path, { method: 'PUT', body: { text } });
  } catch (err) {
    if (err instanceof RemoteStatusError && err.status === 404) {
      throw new HarnessError(
        'rsi.no_signal',
        `服务端没有写提示词的接口（PUT ${path} → 404）：需要 agentia-service ≥ 0.2.3；` +
          `配了 remote.variant 时还需要服务支持变体（≥ 0.4.0），且该变体名要在 service.json 的 variants 里。` +
          '只有老服务时，harness 能改的只有本地那份文件 —— 而远端读的是它自己那份，' +
          '于是验证会测到旧提示词，「涨了」是噪声',
      );
    }
    throw err;
  }
}

/**
 * 变体槽的 query（`?variant=<name>`）；没配变体时是空串。
 *
 * 路径里已经有 `?` 时用 `&`：`promptsPath` 是配置项，有人会把它写成
 * `/admin/prompts?tenant=ops` 这种带参形式，直接拼 `?` 会得到一个坏 URL。
 */
export function variantQuery(remote: RemoteConfig): string {
  return queryOf(remote.promptsPath, remote.variant);
}

/** `variant === undefined` 就是**已发布那张表**（线上服务真正跑的那份） */
function queryOf(promptsPath: string, variant: string | undefined): string {
  if (variant === undefined) return '';
  const sep = promptsPath.includes('?') ? '&' : '?';
  return `${sep}variant=${encodeURIComponent(variant)}`;
}

/**
 * 整张表的路径。**变体必须显式传**：不传就是已发布那张 —— 判据 1（线上不变）要读的
 * 正是它，而当时的 `remote` 里 `variant` 是有值的，所以不能从配置推。
 */
export function tablePath(remote: RemoteConfig, variant?: string): string {
  return `${remote.promptsPath}${queryOf(remote.promptsPath, variant)}`;
}

/** 一张表的快照：agent → 正文 digest（`undefined` = 服务报了这个 agent 但没有文件提示词） */
export type TableSnapshot = ReadonlyMap<string, string | undefined>;

/**
 * 读一整张表。
 *
 * 与 `assertLive` 分开是因为用途不同：那个问「候选生效了吗」（对单个 agent 断言），
 * 这个问「这张表和刚才比变了吗」（要整张，否则新增/消失的 agent 会被漏掉）。
 */
export async function readTable(wire: PromptWire, variant?: string): Promise<TableSnapshot> {
  const res = await wire.call<PromptsResponse>(tablePath(wire.remote, variant), {
    method: 'GET',
    retries: wire.retries,
  });
  const out = new Map<string, string | undefined>();
  for (const item of res.agents ?? []) {
    if (item.agent !== undefined) out.set(item.agent, item.prompt?.digest);
  }
  return out;
}

/**
 * 「候选真的生效了吗」——拿服务报的 digest 与期望值对账。
 *
 * 这一步是整个远程 stage 的判据：它不关心文件写没写成功、重载返回没返回 ok，
 * 只问「服务现在跑的正文，是不是我以为的那一份」。
 */
export async function assertLive(
  wire: PromptWire,
  target: string,
  expected: string | undefined,
): Promise<void> {
  // 读哪张表要跟着写哪张表：配了变体时服务把两套 digest 都报得出来，读错了就会
  // 「写入影子、核对线上」—— 于是每次断言都失败，或者更糟：线上碰巧等于候选时假通过
  const actual = (await readTable(wire, wire.remote.variant)).get(agentOf(target));
  if (expected !== undefined && actual === expected) return;
  throw new HarnessError(
    'rsi.no_signal',
    `候选没有真的生效：${target} 服务报 ${actual ?? '（没这个 agent）'}，期望 ${expected ?? '（空）'}。` +
      `映射文件是 ${wire.remote.prompts[target] ?? '（没配）'} —— 跨机部署时它不是服务读的那份，` +
      '本地写盘不会让远端改变。把 staging 修好再跑，否则这一轮验证的是旧提示词',
  );
}

/** 读文件正文（去 frontmatter）—— 与服务侧 `loadPromptFile` 同一口径 */
export function readBody(file: string): string {
  const text = readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return text.trim();
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
  if (end === -1) {
    throw new HarnessError('config.invalid', `${file} 的 frontmatter 未闭合`);
  }
  return lines
    .slice(end + 1)
    .join('\n')
    .trim();
}
