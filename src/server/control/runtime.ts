import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ModelClient } from '@migor/agentia';
import type { AssetSet } from '../../assets/types.js';
import type { HarnessConfig } from '../../config/index.js';
import type { ReadStore } from '../../store/index.js';
import type { Auth, Identity } from './auth.js';
import type { JobManager } from './jobs.js';
import type { LoopManager } from './loop-types.js';

/** 调度层拿到的运行时句柄（由 serve.ts 装配；读写两面共用同一份 config 与存储） */
export interface ControlRuntime {
  readonly config: HarnessConfig;
  readonly store: ReadStore;
  readonly auth: Auth;
  readonly jobs: JobManager;
  readonly loop: LoopManager;
  readonly agent?: string | undefined;
  readonly client?: ModelClient | undefined;
  readonly maxBody: number;
  /** 重新扫资产并替换服务进程的快照（采纳/资产保存后调用，让 /v1/run 立刻用新正文） */
  refreshAssets(): AssetSet;
}

export interface Reply {
  readonly status: number;
  readonly json: unknown;
  readonly headers?: Record<string, string> | undefined;
}

export interface Call {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  readonly body: Record<string, unknown>;
  readonly params: Record<string, string>;
  readonly who: Identity;
  readonly rt: ControlRuntime;
}

export function sendReply(res: ServerResponse, reply: Reply): void {
  const text = JSON.stringify(reply.json);
  res.writeHead(reply.status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    ...(reply.headers ?? {}),
  });
  res.end(text);
}

export function ok(json: unknown, headers?: Record<string, string>): Reply {
  return { status: 200, json, ...(headers !== undefined ? { headers } : {}) };
}
