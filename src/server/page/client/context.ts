/**
 * 跨视图的上下文与数据获取 hook。
 *
 * 刷新按钮、鉴权通过与 20 秒自动刷新都只做一件事：把 `tick` 加一，
 * 每个视图的 `useResource` 跟着重取 —— 不需要全局缓存失效协议。
 */
import { createContext } from 'preact';
import { useContext, useEffect, useState } from 'preact/hooks';

export type Theme = 'dark' | 'light';

export interface AppContextValue {
  readonly tick: number;
  readonly theme: Theme;
  refresh(): void;
  toggleTheme(): void;
}

export const AppContext = createContext<AppContextValue>({
  tick: 0,
  theme: 'dark',
  refresh: () => undefined,
  toggleTheme: () => undefined,
});

export interface Resource<T> {
  readonly data: T | undefined;
  readonly error: Error | null;
  readonly loading: boolean;
}

export function useResource<T>(load: () => Promise<T>, deps: readonly unknown[]): Resource<T> {
  const { tick } = useContext(AppContext);
  const [state, setState] = useState<Resource<T>>({
    data: undefined,
    error: null,
    loading: true,
  });

  useEffect(() => {
    let alive = true;
    setState((s) => ({ data: s.data, error: null, loading: true }));
    load().then(
      (data) => {
        if (alive) setState({ data, error: null, loading: false });
      },
      (e: unknown) => {
        if (alive) {
          setState({
            data: undefined,
            error: e instanceof Error ? e : new Error(String(e)),
            loading: false,
          });
        }
      },
    );
    return () => {
      alive = false;
    };
  }, [...deps, tick]);

  return state;
}

export function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}
