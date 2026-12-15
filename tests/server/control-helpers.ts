import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { discoverAssets } from '../../src/assets/discover.ts';
import { loadConfig } from '../../src/config/index.ts';
import { type ServerOptions, startServer } from '../../src/server/serve.ts';

/** 操作面测试的公共夹具：一个能跑 eval / 改资产 / 标定的最小工程 */
export function makeProject(configExtra: Record<string, unknown> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'harness-control-'));
  const w = (rel: string, text: string): void => {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text, 'utf8');
  };
  w('harness.config.json', JSON.stringify({ model: 'claude-opus-5', ...configExtra }));
  w('agents/main.md', '---\nname: main\nversion: 1\ndescription: 主 agent\n---\n你是执行者。\n');
  w(
    'evals/a.md',
    '---\nname: a\nsplit: train\nexpect_ok: true\nexpect_contains: hello\n---\n\n打个招呼\n',
  );
  w('evals/rubrics/tone.md', '# 语气\n- 是否礼貌\n- 是否简洁\n');
  return root;
}

export interface Served {
  readonly base: string;
  readonly root: string;
  close(): Promise<void>;
}

export async function serve(root: string, overrides: Partial<ServerOptions> = {}): Promise<Served> {
  const config = loadConfig(root);
  const assets = discoverAssets({
    skills: config.skillsDir,
    agents: config.agentsDir,
    tools: config.toolsDir,
  });
  const server = await startServer({ config, assets, port: 0, ...overrides });
  return { base: `http://127.0.0.1:${server.port}`, root, close: () => server.close() };
}

export interface ReqOpts {
  readonly body?: unknown;
  readonly token?: string;
  readonly cookie?: string;
  readonly csrf?: string;
}

export async function call(
  base: string,
  method: string,
  path: string,
  opts: ReqOpts = {},
): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> {
  const headers: Record<string, string> = {};
  if (opts.token !== undefined) headers.authorization = `Bearer ${opts.token}`;
  if (opts.cookie !== undefined) headers.cookie = opts.cookie;
  if (opts.csrf !== undefined) headers['x-csrf-token'] = opts.csrf;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(base + path, {
    method,
    headers,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const text = await res.text();
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body, headers: res.headers };
}

export async function login(
  base: string,
  token: string,
): Promise<{ cookie: string; csrf: string; role: string; user: string }> {
  const r = await call(base, 'POST', '/api/auth/login', { body: { token } });
  if (r.status !== 200) throw new Error(`login failed: ${r.status} ${JSON.stringify(r.body)}`);
  const setCookie = r.headers.get('set-cookie') ?? '';
  const cookie = setCookie.split(';')[0] ?? '';
  const user = r.body.user as { name: string; role: string };
  return {
    cookie,
    csrf: String(r.body.csrf),
    role: user.role,
    user: user.name,
  };
}

export async function waitFor<T>(
  get: () => Promise<T>,
  done: (v: T) => boolean,
  timeoutMs = 5000,
): Promise<T> {
  const started = Date.now();
  for (;;) {
    const v = await get();
    if (done(v)) return v;
    if (Date.now() - started > timeoutMs) throw new Error('waitFor 超时');
    await new Promise((r) => setTimeout(r, 20));
  }
}
