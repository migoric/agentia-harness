#!/usr/bin/env node
/**
 * 把 `MIGRATIONS` 导出成一份可以直接交给 PG 的 DDL（`docs/schema.sql`）。
 *
 * 为什么需要它：表本来就是自动建的 —— 容器 `entrypoint.sh` 启动第一件事就是
 * `db migrate`（幂等，兼作等库探针）。所以「部署缺表」从来不是缺代码，缺的是**可交付
 * 的证据**：给 DBA 审、给只读账号授权、在没有执行环境的地方手工建库、以及回答
 * 「库里实际结构跟迁移跑全了没有」。
 *
 * 为什么是生成而不是手写：`docs/storage.md` §5.2 有一份 0.5.1 之前的提案期 DDL，
 * 它和实现早就分叉了（表名还没有 `harness_` 前缀、缺 `harness_workspace` 与
 * `harness_rsi_spend`、列名也对不上）。手抄的第二份文档一定会漂 —— 这里的办法是
 * 让文档从**唯一事实源**长出来：读编译产物里的 `MIGRATIONS`，也就是运行时真正会
 * 执行的那一份。
 *
 * 读 `dist/` 而不是 `src/`：`src/store/schema.ts` 是 TypeScript，而这是个 `.mjs`
 * （要能在没有 tsx 的环境里跑，也要能在 `prepublishOnly` 里跑）。代价是必须先 build，
 * 这一点在缺失时会直接说清楚，而不是去猜。
 *
 * `--check` 用于门禁：只比对不写盘，文件落后于迁移就非零退出 —— 与 `version:check`
 * 同一个用意（「忘了同步」这类事应该由机器发现，不该靠 review）。
 *
 * 生成时刻刻意不写进文件：否则每次 build 都产生一次无意义的 diff，`--check` 也就
 * 永远没法过。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outPath = join(root, 'docs', 'schema.sql');
const schemaPath = join(root, 'dist', 'store', 'schema.js');

if (!existsSync(schemaPath)) {
  console.error(
    `没有 ${schemaPath}。这份 DDL 从编译产物里的 MIGRATIONS 导出（要的就是运行时真正会执行的那一份），先跑 npm run build`,
  );
  process.exit(1);
}

const { MIGRATIONS, SCHEMA_VERSION } = await import(pathToFileURL(schemaPath).href);

const rule = (label) => {
  const width = Math.max(4, 66 - label.length);
  return `-- ${label} ${'═'.repeat(width)}`;
};

const header = `-- 读数库 DDL（PostgreSQL）—— 由 \`npm run db:ddl\` 从 \`src/store/schema.ts\` 生成。
--
-- **不要手改这个文件。** 它只是迁移的影子：改结构请追加一条迁移，再重新生成
-- （\`npm run db:ddl\`）。手改会让文件与迁移分叉，而分叉的表现是「某个查询在某些
-- 机器上少一列」—— 那是最难查的一类问题。
--
-- 表**不需要你手工建**：容器启动时 \`db migrate\` 会自动建（\`docker/entrypoint.sh\`
-- 第一步），所以正常部署到这里就够了。这份文件的用途是另外四件：
--
--   1. 审阅：一次看完库里有什么表、什么约束、什么索引，不用读 TypeScript；
--   2. 手工建库：托管环境只给 DDL、不让跑应用时，先照着建出来；
--   3. 授权：给只读账号 \`grant select\` 之前，得先知道表有哪些；
--   4. 比对：库里实际结构 vs 这份文件 = 「迁移跑全了没有」的答案。
--
-- 手工执行是安全的：每条语句都幂等（\`if not exists\` / \`if exists\` / \`create or replace\`），
-- 重复执行不改变结果。但执行完仍建议跑一次 \`harness db migrate\`，让它把
-- \`harness_migration\` 的记录补上 —— 否则下次启动会重跑一遍整段 SQL。幂等所以无害，
-- 只是白跑。
--
-- schema 版本：${SCHEMA_VERSION}（共 ${MIGRATIONS.length} 条迁移）
--
-- 方言只支持 PostgreSQL（没有 SQLite 分支）：\`timestamptz\` / \`bigint\` / \`jsonb\`
-- 一次写死。理由见 \`docs/storage.md\` §5.2「实现差异」。`;

const body = MIGRATIONS.map(
  (m) => `${rule(`migration ${m.version}: ${m.name}`)}\n${m.sql.trim()}`,
).join('\n\n');

const text = `${header}\n\n${body}\n`;

if (process.argv.includes('--check')) {
  const prev = existsSync(outPath) ? readFileSync(outPath, 'utf8') : '';
  if (prev === text) {
    console.log(`schema.sql 与迁移同步（schema ${SCHEMA_VERSION}，${MIGRATIONS.length} 条）`);
    process.exit(0);
  }
  console.error(
    prev === ''
      ? 'docs/schema.sql 不存在 —— 跑 npm run db:ddl 生成'
      : 'docs/schema.sql 落后于 src/store/schema.ts 的 MIGRATIONS —— 跑 npm run db:ddl 重新生成',
  );
  process.exit(1);
}

writeFileSync(outPath, text, 'utf8');
console.log(
  `schema.sql → schema ${SCHEMA_VERSION}，${MIGRATIONS.length} 条迁移，${text.length} 字节`,
);
