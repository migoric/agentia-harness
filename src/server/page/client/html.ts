/**
 * Preact + htm 的全局绑定。
 *
 * htm 把模板字面量编译成 `h()` 调用 —— 所有文本都经过 Preact 的文本节点写入，
 * 不会把工作区里来的字符串当 HTML 解析（看板的核心安全不变量）。
 */

import htm from 'htm';
import { type ComponentChildren, Fragment, h, type VNode } from 'preact';

export type { ComponentChildren, VNode };

type HtmlTag = (strings: TemplateStringsArray, ...values: readonly unknown[]) => VNode;

interface HtmBinder {
  bind(hFn: typeof h): HtmlTag;
}

// NodeNext 下 htm 的 `.d.ts` 被当成 CJS 命名空间，运行时默认导出才是函数
const mod = htm as unknown as Partial<HtmBinder> & { default?: HtmBinder };
const binder = typeof mod.bind === 'function' ? (mod as HtmBinder) : mod.default;
if (binder === undefined) throw new Error('htm 模块缺少默认导出');

export const html: HtmlTag = binder.bind(h);
export { Fragment, h };
