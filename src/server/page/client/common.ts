/** 视图共用：加载态 / 401 鉴权界面 / 详情页头 */
import { useContext, useState } from 'preact/hooks';
import { ApiError, saveKey, toast } from './api.js';
import { AppContext, type Resource } from './context.js';
import { type ComponentChildren, Fragment, html } from './html.js';
import { Icon } from './icons.js';
import { navigate } from './router.js';
import { ErrorBox, Skeleton } from './ui.js';

export function AuthPanel() {
  const { refresh } = useContext(AppContext);
  const [value, setValue] = useState('');
  return html`<div class="auth">
    <h2>需要访问凭据</h2>
    <p>这个服务配了鉴权。key 只存在本标签页的 sessionStorage 里，不会发到别处。</p>
    <form
      onSubmit=${(e: Event) => {
        e.preventDefault();
        saveKey(value);
        toast('凭据已保存');
        refresh();
      }}
    >
      <input
        type="password"
        placeholder="粘贴 key（只填 key，不含 Bearer）"
        aria-label="访问 key"
        autoFocus
        value=${value}
        onInput=${(e: Event) => setValue((e.target as HTMLInputElement).value)}
      />
      <button type="submit">载入</button>
    </form>
  </div>`;
}

export function Loadable<T>({
  res,
  render,
}: {
  res: Resource<T>;
  render: (data: T) => ComponentChildren;
}) {
  if (res.error) {
    if (res.error instanceof ApiError && res.error.status === 401) {
      return html`<${AuthPanel} />`;
    }
    return html`<${ErrorBox} message=${res.error.message} />`;
  }
  if (res.data === undefined) return html`<${Skeleton} />`;
  return html`<${Fragment}>${render(res.data)}</${Fragment}>`;
}

export function DetailHead({
  title,
  meta,
  backHref,
  backLabel,
  actions,
}: {
  title: string;
  meta?: string;
  backHref?: string;
  backLabel?: string;
  actions?: ComponentChildren;
}) {
  return html`<div class="detail-head">
    <div class="detail-title">
      <div class="t">${title}</div>
      ${meta ? html`<div class="meta">${meta}</div>` : null}
    </div>
    <div class="grow"></div>
    ${actions}
    ${
      backHref
        ? html`<button class="ghost" onClick=${() => navigate(backHref)}>
          <${Icon} name="arrowLeft" size=${14} /> ${backLabel ?? '返回'}
        </button>`
        : null
    }
  </div>`;
}

export function Toolbar({ children }: { children: ComponentChildren }) {
  return html`<div class="toolbar">${children}</div>`;
}

export function ToolbarHint({ text }: { text: string }) {
  return html`<span class="hint">${text}</span>`;
}

export function ToolbarGrow() {
  return html`<div class="grow"></div>`;
}
