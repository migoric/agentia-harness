/**
 * 客户端网络与系统边界：只发 GET、key 只进 sessionStorage、错误统一成 ApiError。
 *
 * 与旧版一样**不写任何服务端状态**：唯一的本地写是主题偏好与访问 key。
 */

export class ApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

const KEY_STORAGE = 'harness-key';

export function readKey(): string {
  try {
    return sessionStorage.getItem(KEY_STORAGE) ?? '';
  } catch {
    return '';
  }
}

/** 容忍整条 `Bearer xxx` 被粘进来；只留 key 本身 */
export function normalizeKey(raw: string): string {
  return raw.trim().replace(/^Bearer\s+/i, '');
}

export function saveKey(raw: string): void {
  try {
    sessionStorage.setItem(KEY_STORAGE, normalizeKey(raw));
  } catch {
    /* 隐私模式下存不了，下次再问 */
  }
}

export async function api<T>(path: string): Promise<T> {
  const headers: Record<string, string> = {};
  const k = readKey();
  if (k) headers.authorization = `Bearer ${k}`;
  let res: Response;
  try {
    res = await fetch(path, { headers, cache: 'no-store' });
  } catch (e) {
    throw new ApiError(`网络错误：${e instanceof Error ? e.message : String(e)}`, 0);
  }
  if (res.status === 401) throw new ApiError('unauthorized', 401);
  if (!res.ok) {
    const text = await res.text();
    let msg = text;
    try {
      const parsed = JSON.parse(text) as { error?: unknown };
      if (typeof parsed.error === 'string') msg = parsed.error;
    } catch {
      /* 非 JSON 错误页，原文截断即可 */
    }
    throw new ApiError(`${res.status} · ${String(msg).slice(0, 200)}`, res.status);
  }
  return (await res.json()) as T;
}

type ToastListener = (msg: string) => void;
const toastListeners = new Set<ToastListener>();

export function onToast(fn: ToastListener): () => void {
  toastListeners.add(fn);
  return () => toastListeners.delete(fn);
}

export function toast(msg: string): void {
  for (const fn of toastListeners) fn(msg);
}

export function copyText(text: string): void {
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(
      () => toast('已复制'),
      () => toast(text),
    );
  } else {
    toast(text);
  }
}
