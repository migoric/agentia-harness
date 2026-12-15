/**
 * 操作面路由表（`owner: 'control'`）：写工作区的人类操作都在这里，与只读面同表同源。
 *
 * 为什么单独一个文件：`routes.ts` 是契约与匹配的**根**，单文件 ≤400 行守卫不该阻止
 * 新能力登记进同一张表。表仍是同一份（`routes.ts` 把它们拼进 `ROUTES`），所以
 * openapi、405、路由一致性断言全部自动覆盖到这些路径。
 *
 * `capability` 是权限点（角色映射在 `control/auth.ts`）：调度层在碰数据之前先按它
 * 拒绝。**只读路径不写 capability**，沿用原来那套鉴权。
 */
import type { Capability } from './control/auth.js';
import type { RouteDef } from './routes.js';

const control = (r: Omit<RouteDef, 'owner' | 'group'> & { capability?: Capability }): RouteDef => ({
  ...r,
  owner: 'control',
  group: 'control',
});

export const CONTROL_ROUTES: readonly RouteDef[] = [
  control({
    method: 'POST',
    path: '/api/auth/login',
    summary: '用 token 换会话 cookie（返回 CSRF token 与角色）',
    needsAuth: false,
  }),
  control({
    method: 'POST',
    path: '/api/auth/logout',
    summary: '登出（清当前会话与 cookie）',
    needsAuth: true,
  }),
  control({
    method: 'GET',
    path: '/api/auth/session',
    summary: '当前会话/身份（未登录 200 + authenticated:false）',
    needsAuth: false,
  }),
  control({
    method: 'GET',
    path: '/api/judge-gold',
    summary: '判官校准样本与清单列表、校准门槛与最近一致率',
    needsAuth: true,
  }),
  control({
    method: 'PUT',
    path: '/api/judge-gold',
    summary: '保存人工标注（带文件指纹乐观锁 + 逐条校验）',
    needsAuth: true,
    capability: 'label',
  }),
  control({
    method: 'GET',
    path: '/api/loop',
    summary: '在线闭环：当前状态、历史运行与就绪度（校准 / 最新报告 / 待批）',
    needsAuth: true,
  }),
  control({
    method: 'POST',
    path: '/api/loop',
    summary: '启动在线闭环（基线评测 → RSI → 审批 → 采纳后验证评测，逐步跑）',
    needsAuth: true,
    capability: 'job',
  }),
  control({
    method: 'POST',
    path: '/api/loop/stop',
    summary: '停止在线闭环（中止等待/当前步骤，终态 cancelled / server_closed）',
    needsAuth: true,
    capability: 'job',
  }),
  control({
    method: 'GET',
    path: '/api/benchmark',
    summary: '基准跑分：历史记录与无效文件清单（?limit=20）',
    needsAuth: true,
  }),
  control({
    method: 'GET',
    path: '/api/benchmark/:id',
    summary: '单次基准跑分详情（各臂 scorecard、逐用例矩阵与按 tag 分片）',
    needsAuth: true,
    params: [{ name: 'id', description: '跑分记录 id，例如 bench-abc123-1a2b3c' }],
  }),
  control({
    method: 'POST',
    path: '/api/benchmark',
    summary: '发起一次基准跑分：同一套冻结用例上多模型 × 多 agent 同台跑分',
    needsAuth: true,
    capability: 'job',
  }),
  control({
    method: 'GET',
    path: '/api/datasets',
    summary: '数据集列表：源数据集摘要、无效文件与跨数据集最近采集（?limit=20）',
    needsAuth: true,
  }),
  control({
    method: 'POST',
    path: '/api/datasets',
    summary: '新建数据集源资产（evals/datasets/<name>/：DATASET.md + rows.csv）',
    needsAuth: true,
    capability: 'case-edit',
  }),
  control({
    method: 'GET',
    path: '/api/datasets/:name',
    summary: '单个数据集详情（列、行、引用它的用例模板与采集记录）',
    needsAuth: true,
    params: [{ name: 'name', description: '数据集名，例如 faq-basic' }],
  }),
  control({
    method: 'PUT',
    path: '/api/datasets/:name',
    summary: '保存数据集源改动（task / rows / description / notes，文件指纹乐观锁）',
    needsAuth: true,
    capability: 'case-edit',
    params: [{ name: 'name', description: '数据集名' }],
  }),
  control({
    method: 'POST',
    path: '/api/datasets/:name/runs',
    summary: '发起一次数据集采集：按行执行 agent 收集输出（落到任务队列）',
    needsAuth: true,
    capability: 'job',
    params: [{ name: 'name', description: '数据集名' }],
  }),
  control({
    method: 'GET',
    path: '/api/datasets/:name/runs/:runId',
    summary: '单次采集详情（逐行输出、状态与人工标注）',
    needsAuth: true,
    params: [
      { name: 'name', description: '数据集名' },
      { name: 'runId', description: '采集记录 id，例如 ds-abc123-1a2b3c' },
    ],
  }),
  control({
    method: 'PUT',
    path: '/api/datasets/:name/runs/:runId/labels',
    summary: '保存人工 pass/fail 标注与备注（整份替换 + 指纹乐观锁）',
    needsAuth: true,
    capability: 'label',
    params: [
      { name: 'name', description: '数据集名' },
      { name: 'runId', description: '采集记录 id' },
    ],
  }),
  control({
    method: 'POST',
    path: '/api/datasets/:name/runs/:runId/harvest',
    summary: '把失败行（已标 fail 或 keys 指定的行）回流成 evals/ 下的用例',
    needsAuth: true,
    capability: 'case-edit',
    params: [
      { name: 'name', description: '数据集名' },
      { name: 'runId', description: '采集记录 id' },
    ],
  }),
  control({
    method: 'GET',
    path: '/api/loop/:id',
    summary: '单条闭环运行详情（阶段、报告/轮次引用，以及本运行仍待批的提案）',
    needsAuth: true,
    params: [{ name: 'id', description: '闭环运行 id，例如 loop-abc123-1a2b3c' }],
  }),
  control({
    method: 'GET',
    path: '/api/jobs',
    summary: '任务列表（eval / rsi / regress / draft 的排队、进度与结果）',
    needsAuth: true,
  }),
  control({
    method: 'POST',
    path: '/api/jobs',
    summary: '提交任务（预检 + 队列；执行时持工作区锁）',
    needsAuth: true,
    capability: 'job',
  }),
  control({
    method: 'GET',
    path: '/api/jobs/:id',
    summary: '单个任务状态与结果',
    needsAuth: true,
    params: [{ name: 'id', description: 'job id，例如 job-abc123' }],
  }),
  control({
    method: 'POST',
    path: '/api/jobs/:id/cancel',
    summary: '取消排队中或执行中的任务',
    needsAuth: true,
    capability: 'job',
    params: [{ name: 'id', description: 'job id' }],
  }),
  control({
    method: 'GET',
    path: '/api/approvals',
    summary: '待批提案（含当前文件指纹是否漂移）',
    needsAuth: true,
  }),
  control({
    method: 'POST',
    path: '/api/approvals/:id/accept',
    summary: '批准并落盘待批提案（复用 acceptManually + 工作区锁）',
    needsAuth: true,
    capability: 'approve',
    params: [{ name: 'id', description: '提案 id' }],
  }),
  control({
    method: 'POST',
    path: '/api/approvals/:id/reject',
    summary: '拒绝待批提案（移除记录，写审计）',
    needsAuth: true,
    capability: 'approve',
    params: [{ name: 'id', description: '提案 id' }],
  }),
  control({
    method: 'GET',
    path: '/api/audit',
    summary: '操作审计日志尾（?limit=）',
    needsAuth: true,
    capability: 'audit',
  }),
  control({
    method: 'GET',
    path: '/api/cases',
    summary: '用例与草稿列表',
    needsAuth: true,
  }),
  control({
    method: 'POST',
    path: '/api/cases',
    summary: '新建用例（校验后写 evals/）',
    needsAuth: true,
    capability: 'case-edit',
  }),
  control({
    method: 'POST',
    path: '/api/cases/preview',
    summary: '用例文本校验与行级 diff 预览（不写盘）',
    needsAuth: true,
    capability: 'case-edit',
  }),
  control({
    method: 'POST',
    path: '/api/cases/harvest',
    summary: '把失败 trace 回流成回归用例',
    needsAuth: true,
    capability: 'case-edit',
  }),
  control({
    method: 'POST',
    path: '/api/cases/promote',
    summary: '把 verified 草稿提升进留出集',
    needsAuth: true,
    capability: 'case-edit',
  }),
  control({
    method: 'GET',
    path: '/api/cases/:name',
    summary: '单条用例正文与指纹',
    needsAuth: true,
    params: [{ name: 'name', description: '用例名' }],
  }),
  control({
    method: 'PUT',
    path: '/api/cases/:name',
    summary: '保存用例改动（指纹乐观锁 + 校验）',
    needsAuth: true,
    capability: 'case-edit',
    params: [{ name: 'name', description: '用例名' }],
  }),
  control({
    method: 'GET',
    path: '/api/assets',
    summary: '资产列表（agent / skill，含指纹与警告）',
    needsAuth: true,
  }),
  control({
    method: 'POST',
    path: '/api/assets/preview',
    summary: '资产文本校验与行级 diff 预览（不写盘）',
    needsAuth: true,
    capability: 'asset-edit',
  }),
  control({
    method: 'GET',
    path: '/api/assets/:name',
    summary: '单个资产正文与指纹',
    needsAuth: true,
    params: [{ name: 'name', description: '资产 target，例如 agent:main（URL 编码）' }],
  }),
  control({
    method: 'PUT',
    path: '/api/assets/:name',
    summary: '保存资产改动（指纹乐观锁 + 完整资产发现校验）',
    needsAuth: true,
    capability: 'asset-edit',
    params: [{ name: 'name', description: '资产 target，例如 agent:main' }],
  }),
];
