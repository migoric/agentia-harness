/**
 * 操作面处理器：用例与资产编辑（列表 / 详情 / 预览 / 保存 / 回流 / 提升）。
 * 写入统一在这层记审计；校验/乐观锁在 `edits-cases.ts` / `edits-assets.ts`。
 */
import type { RouteDef } from '../routes.js';
import { recordAudit } from './audit.js';
import { getAssetDetail, listAssetItems, previewAsset, saveAsset } from './edits-assets.js';
import {
  getCaseDetail,
  harvestOnWeb,
  listCaseItems,
  previewCase,
  promoteOnWeb,
  saveCase,
} from './edits-cases.js';
import { type Call, ok, type Reply } from './runtime.js';

export async function handleEditRoute(route: RouteDef, call: Call): Promise<Reply> {
  if (route.path.startsWith('/api/cases')) return casesRoute(route, call);
  if (route.path.startsWith('/api/assets')) return assetsRoute(route, call);
  return { status: 404, json: { error: `没有处理器：${route.path}` } };
}

function casesRoute(route: RouteDef, call: Call): Reply {
  const { rt, who, body, params } = call;
  const cfg = rt.config;
  if (route.method === 'GET' && route.path === '/api/cases') return ok(listCaseItems(cfg));
  if (route.method === 'POST' && route.path === '/api/cases/preview') {
    return ok(previewCase(cfg, body));
  }
  if (route.method === 'POST' && route.path === '/api/cases/harvest') {
    const r = harvestOnWeb(cfg, body);
    recordAudit(cfg, who, {
      action: 'case.harvest',
      target: r.name,
      detail: { file: r.file, summary: r.summary },
    });
    return ok(r);
  }
  if (route.method === 'POST' && route.path === '/api/cases/promote') {
    const name = typeof body.name === 'string' ? body.name : '';
    const r = promoteOnWeb(cfg, name);
    recordAudit(cfg, who, { action: 'case.promote', target: name, detail: r });
    return ok(r);
  }
  if (route.method === 'POST' && route.path === '/api/cases') {
    const r = saveCase(cfg, { ...body, create: true });
    recordAudit(cfg, who, { action: 'case.create', target: r.name, detail: { file: r.file } });
    return ok(r);
  }
  const name = params.name ?? '';
  if (route.method === 'GET') return ok(getCaseDetail(cfg, name));
  if (route.method === 'PUT') {
    const r = saveCase(cfg, { ...body, name, create: false });
    recordAudit(cfg, who, {
      action: 'case.update',
      target: name,
      detail: { file: r.file, names: r.names },
    });
    return ok(r);
  }
  return { status: 404, json: { error: `没有处理器：${route.method} ${route.path}` } };
}

function assetsRoute(route: RouteDef, call: Call): Reply {
  const { rt, who, body, params } = call;
  const cfg = rt.config;
  if (route.method === 'GET' && route.path === '/api/assets') return ok(listAssetItems(cfg));
  if (route.method === 'POST' && route.path === '/api/assets/preview') {
    const target = typeof body.target === 'string' ? body.target : '';
    return ok(previewAsset(cfg, target, body));
  }
  const target = params.name ?? '';
  if (route.method === 'GET') return ok(getAssetDetail(cfg, target));
  if (route.method === 'PUT') {
    const r = saveAsset(cfg, target, body);
    rt.refreshAssets();
    recordAudit(cfg, who, { action: 'asset.save', target, detail: { file: r.file } });
    return ok(r);
  }
  return { status: 404, json: { error: `没有处理器：${route.method} ${route.path}` } };
}
