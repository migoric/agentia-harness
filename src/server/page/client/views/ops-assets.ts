/** 操作台 · 资产：列表 / 正文编辑（完整发现校验预览 + 指纹乐观锁）/ 保存后刷新服务快照 */
import { useState } from 'preact/hooks';
import { api, toast } from '../api.js';
import { Loadable } from '../common.js';
import { useResource } from '../context.js';
import { html } from '../html.js';
import { type LineDiff, writeJson } from '../ops-api.js';
import { OpsError, PreviewBlock, type PreviewResult } from '../ops-ui.js';
import { Empty, Panel, Pill } from '../ui.js';

interface AssetItem {
  readonly target: string;
  readonly kind: string;
  readonly name: string;
  readonly file: string;
  readonly description: string;
  readonly version: string;
  readonly retired: boolean;
}

interface AssetDetail extends AssetItem {
  readonly text: string;
  readonly fingerprint: string;
}

interface AssetList {
  readonly assets: readonly AssetItem[];
  readonly warnings: readonly string[];
  readonly fingerprint: string;
}

export function OpsAssetsView() {
  const [nonce, setNonce] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const res = useResource(() => api<AssetList>('/api/assets'), [nonce]);
  const reload = (): void => setNonce((n) => n + 1);

  return html`<div class="stack">
    <${Panel} title="资产列表" hint="agents/ 与 skills/；保存后进程快照立即刷新（/health 不再报漂移）">
      <${OpsError} error=${error} />
      <${Loadable}
        res=${res}
        render=${(d: AssetList) =>
          html`<div>
            ${
              d.warnings.length > 0
                ? html`<div class="chips mt10">
                  ${d.warnings.map((w) => html`<${Pill} text=${w} kind="warn" />`)}
                </div>`
                : null
            }
            ${
              d.assets.length === 0
                ? html`<${Empty} title="还没有资产" hint="agents/ 或 skills/ 下放一份 Markdown 资产。" />`
                : html`<div class="table-wrap mt10"><table class="tbl">
                  <thead><tr><th>target</th><th>文件</th><th>版本</th><th>描述</th><th>状态</th></tr></thead>
                  <tbody>
                    ${d.assets.map(
                      (a) => html`<tr
                        class="click ${selected === a.target ? 'sel' : ''}"
                        onClick=${() => setSelected(a.target)}
                      >
                        <td class="name">${a.target}</td>
                        <td class="mono">${a.file}</td>
                        <td class="mono">${a.version}</td>
                        <td><div class="ops-cell">${a.description}</div></td>
                        <td>${a.retired ? html`<${Pill} text="retired" kind="warn" />` : 'active'}</td>
                      </tr>`,
                    )}
                  </tbody>
                </table></div>`
            }
          </div>`}
      />
    </${Panel}>
    ${
      selected !== null
        ? html`<${AssetEditor} key=${`${selected}:${nonce}`} target=${selected} onSaved=${reload} onError=${setError} />`
        : null
    }
  </div>`;
}

function AssetEditor({
  target,
  onSaved,
  onError,
}: {
  target: string;
  onSaved: () => void;
  onError: (msg: string | null) => void;
}) {
  const res = useResource(
    () => api<AssetDetail>(`/api/assets/${encodeURIComponent(target)}`),
    [target],
  );
  return html`<${Loadable}
    res=${res}
    render=${(d: AssetDetail) => html`<${AssetEditorInner} key=${d.fingerprint} detail=${d} onSaved=${onSaved} onError=${onError} />`}
  />`;
}

function AssetEditorInner({
  detail,
  onSaved,
  onError,
}: {
  detail: AssetDetail;
  onSaved: () => void;
  onError: (msg: string | null) => void;
}) {
  const [text, setText] = useState(detail.text);
  const [fp, setFp] = useState(detail.fingerprint);
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const doPreview = async (): Promise<void> => {
    setError(null);
    try {
      const r = await writeJson<{ ok: boolean; errors: string[]; diff: LineDiff }>(
        'POST',
        '/api/assets/preview',
        { target: detail.target, text },
      );
      setPreview(r);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const save = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    onError(null);
    try {
      const r = await writeJson<{ file: string; fingerprint: string }>(
        'PUT',
        `/api/assets/${encodeURIComponent(detail.target)}`,
        { text, fingerprint: fp },
      );
      setFp(r.fingerprint);
      toast(`已保存 ${r.file}`);
      setPreview(null);
      onSaved();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      onError(msg);
    } finally {
      setBusy(false);
    }
  };

  return html`<${Panel}
    title=${`编辑资产 · ${detail.target}`}
    hint=${`${detail.file} · 指纹 ${fp.slice(0, 12)} · 校验走完整资产发现（重名 / 缺描述 / 引用不存在的工具都会拦住）`}
    actions=${html`<div class="chips">
      <button class="ghost" onClick=${() => void doPreview()}>校验预览</button>
      <button class="ghost primary" disabled=${busy} onClick=${() => void save()}>
        ${busy ? '保存中…' : '保存'}
      </button>
    </div>`}
  >
    <textarea
      class="ops-editor mono-area"
      rows=${18}
      value=${text}
      onInput=${(e: Event) => setText((e.target as HTMLTextAreaElement).value)}
    />
    <${OpsError} error=${error} />
    <${PreviewBlock} preview=${preview} />
  </${Panel}>`;
}
