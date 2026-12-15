/** 操作台外壳：会话（登录/登出）+ 五个子页签 */
import { useContext, useState } from 'preact/hooks';
import { toast } from '../api.js';
import { Loadable } from '../common.js';
import { AppContext, useResource } from '../context.js';
import { html } from '../html.js';
import { fetchSession, loginWithToken, logoutSession, type SessionInfo } from '../ops-api.js';
import { Panel, Pill } from '../ui.js';
import { OpsApprovalsView } from './ops-approvals.js';
import { OpsAssetsView } from './ops-assets.js';
import { OpsAuditView } from './ops-audit.js';
import { OpsCasesView } from './ops-cases.js';
import { OpsJobsView } from './ops-jobs.js';
import { OpsLabelView } from './ops-label.js';

export const OPS_TABS: readonly (readonly [string, string])[] = [
  ['label', '标注'],
  ['jobs', '任务'],
  ['approvals', '审批'],
  ['cases', '用例'],
  ['assets', '资产'],
  ['audit', '审计'],
];

export function OpsView({ tab }: { tab?: string }) {
  const res = useResource(() => fetchSession(), []);
  const active = OPS_TABS.some(([k]) => k === tab) ? (tab ?? 'label') : 'label';
  return html`<${Loadable}
    res=${res}
    render=${(s: SessionInfo) => html`<${OpsInner} s=${s} active=${active} />`}
  />`;
}

function OpsInner({ s, active }: { s: SessionInfo; active: string }) {
  const { refresh } = useContext(AppContext);
  return html`<div class="stack">
    <${Panel}
      title="操作台"
      hint="写路径全部鉴权 + CSRF + 审计 + 工作区锁；RSI 自己的写权限仍只在 CLI / rsi --watch"
      badges=${[
        s.authenticated
          ? { text: s.user ? `${s.user.name} · ${s.user.role}` : '已登录', kind: 'ok' as const }
          : { text: s.authEnabled ? '未登录' : '本机回环', kind: 'warn' as const },
      ]}
      actions=${
        s.via === 'session'
          ? html`<button
            class="ghost"
            onClick=${async () => {
              try {
                await logoutSession();
                toast('已登出');
                refresh();
              } catch (e) {
                toast(e instanceof Error ? e.message : String(e));
              }
            }}
          >登出</button>`
          : s.authEnabled && s.via === 'bearer'
            ? html`<${Pill} text="Bearer" kind="accent" />`
            : null
      }
    >
      ${
        !s.authenticated && s.authEnabled
          ? html`<${LoginForm} onDone=${refresh} />`
          : html`<div>
            <div class="chips">
              ${OPS_TABS.map(
                ([k, label]) => html`<a
                  class="chip"
                  href=${`#/ops/${k}`}
                  aria-pressed=${active === k ? 'true' : 'false'}
                >${label}</a>`,
              )}
            </div>
            ${
              !s.authEnabled
                ? html`<div class="hint mt10">
                  服务没配 server.apiKeyEnv / server.users：只接受回环请求，操作直接以本地 approver 落地。
                </div>`
                : s.via === 'bearer'
                  ? html`<div class="hint mt10">当前用 Bearer key（旧单 key 兼容为 legacy/approver）；写操作不要求 CSRF。</div>`
                  : html`<div class="hint mt10">
                    会话 cookie + x-csrf-token；12 小时后需重新登录（重启服务也会掉登录态）。
                  </div>`
            }
          </div>`
      }
    </${Panel}>
    ${
      s.authenticated
        ? html`<div>
          ${active === 'label' ? html`<${OpsLabelView} />` : null}
          ${active === 'jobs' ? html`<${OpsJobsView} />` : null}
          ${active === 'approvals' ? html`<${OpsApprovalsView} />` : null}
          ${active === 'cases' ? html`<${OpsCasesView} />` : null}
          ${active === 'assets' ? html`<${OpsAssetsView} />` : null}
          ${active === 'audit' ? html`<${OpsAuditView} />` : null}
        </div>`
        : null
    }
  </div>`;
}

function LoginForm({ onDone }: { onDone: () => void }) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return html`<form
    class="ops-form"
    onSubmit=${async (e: Event) => {
      e.preventDefault();
      if (token.trim() === '') {
        setError('需要 token');
        return;
      }
      setBusy(true);
      setError(null);
      try {
        await loginWithToken(token.trim());
        setToken('');
        toast('已登录');
        onDone();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    }}
  >
    <label class="wide">
      <span>访问 token（配置在 server.users 对应环境变量里的值；或旧的 server.apiKeyEnv）</span>
      <input
        type="password"
        value=${token}
        placeholder="粘贴 token"
        aria-label="访问 token"
        autoComplete="off"
        onInput=${(e: Event) => setToken((e.target as HTMLInputElement).value)}
      />
    </label>
    <button class="ghost primary" type="submit" disabled=${busy}>
      ${busy ? '登录中…' : '登录'}
    </button>
    ${error !== null ? html`<span class="ops-err">${error}</span>` : null}
    <div class="hint wide">
      登录后写操作要带 CSRF token；标注需要 annotator 及以上，任务/资产需要 operator，审批需要 approver。
    </div>
  </form>`;
}
