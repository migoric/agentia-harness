/** 客户端入口：套用主题后把 Preact 应用挂到 `#app` */
import { render } from 'preact';
import { App, applyTheme, initialTheme } from './app.js';
import { html } from './html.js';

const root = document.getElementById('app');
if (root) {
  applyTheme(initialTheme());
  render(html`<${App} />`, root);
}
