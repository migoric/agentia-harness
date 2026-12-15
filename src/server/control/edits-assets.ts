/**
 * 资产（agent / skill）的 web 编辑面：列表 / 详情 / 预览校验 / 保存。
 *
 * 校验不写盘：`discoverAssets(dirs, { path, text })` 用候选文本替换那一个文件再跑**完整**
 * 的发现与交叉校验（description 必需、工具名唯一、tools 引用存在……）。只在文本上
 * 跑单文件解析会漏掉「新名字和别的资产重名」这类跨文件约束，而那种错在装配期会以
 * 完全不同的样子出现（模型在两个同名工具里随机选）。
 *
 * 保存后由调用方刷新服务进程的运行时资产快照：否则 `/v1/run` 还拿着旧提示词，
 * 而 `/health` 的 drift 会一直亮着。
 */
import { existsSync, readFileSync } from 'node:fs';
import { relative, sep } from 'node:path';
import { discoverAssets } from '../../assets/discover.js';
import { type Asset, assetKey, findAsset } from '../../assets/types.js';
import type { HarnessConfig } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import { withRsiLock } from '../../rsi/record/lock-guard.js';
import { atomicWrite } from '../../util/atomic.js';
import { fingerprint } from '../../util/hash.js';
import { type LineDiff, lineDiff } from './diff.js';

export interface AssetListItem {
  readonly target: string;
  readonly kind: string;
  readonly name: string;
  readonly file: string;
  readonly description: string;
  readonly version: string;
  readonly retired: boolean;
}

export interface AssetDetail extends AssetListItem {
  readonly text: string;
  readonly fingerprint: string;
}

function dirsOf(config: HarnessConfig): { skills: string; agents: string; tools: string } {
  return { skills: config.skillsDir, agents: config.agentsDir, tools: config.toolsDir };
}

function rel(config: HarnessConfig, file: string): string {
  return relative(config.root, file).split(sep).join('/');
}

function discover(config: HarnessConfig, override?: { path: string; text: string }) {
  return override === undefined
    ? discoverAssets(dirsOf(config))
    : discoverAssets(dirsOf(config), override);
}

function itemOf(config: HarnessConfig, a: Asset): AssetListItem {
  return {
    target: assetKey(a),
    kind: a.kind,
    name: a.name,
    file: rel(config, a.path),
    description: a.description,
    version: a.version,
    retired: a.retired,
  };
}

export function listAssetItems(config: HarnessConfig): {
  assets: AssetListItem[];
  warnings: readonly string[];
  fingerprint: string;
} {
  const set = discover(config);
  return {
    assets: [...set.skills, ...set.agents]
      .map((a) => itemOf(config, a))
      .sort((a, b) => a.target.localeCompare(b.target)),
    warnings: set.warnings ?? [],
    fingerprint: set.fingerprint,
  };
}

function find(config: HarnessConfig, target: string): Asset {
  const set = discover(config);
  const a = findAsset(set, target);
  if (a === undefined) {
    const all = [...set.skills, ...set.agents].map((x) => assetKey(x)).sort();
    throw new HarnessError(
      'control.not_found',
      `没有这个资产："${target}"（可用：${all.join(', ')}）`,
    );
  }
  return a;
}

export function getAssetDetail(config: HarnessConfig, target: string): AssetDetail {
  const a = find(config, target);
  if (!existsSync(a.path)) {
    throw new HarnessError('control.not_found', `资产文件不在了：${rel(config, a.path)}`);
  }
  const text = readFileSync(a.path, 'utf8');
  return { ...itemOf(config, a), text, fingerprint: fingerprint(text) };
}

export interface AssetPreview {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly diff: LineDiff;
}

export function previewAsset(
  config: HarnessConfig,
  target: string,
  input: { text?: unknown },
): AssetPreview {
  if (typeof input.text !== 'string' || input.text.trim() === '') {
    throw new HarnessError('control.invalid', '需要非空 text');
  }
  const a = find(config, target);
  const before = existsSync(a.path) ? readFileSync(a.path, 'utf8') : '';
  const errors: string[] = [];
  try {
    discover(config, { path: a.path, text: input.text });
  } catch (e) {
    errors.push(e instanceof Error ? e.message : String(e));
  }
  return { ok: errors.length === 0, errors, diff: lineDiff(before, input.text) };
}

export interface AssetSaveResult {
  readonly target: string;
  readonly file: string;
  readonly fingerprint: string;
  readonly setFingerprint: string;
}

export function saveAsset(
  config: HarnessConfig,
  target: string,
  input: { fingerprint?: unknown; text?: unknown },
): AssetSaveResult {
  if (typeof input.text !== 'string' || input.text.trim() === '') {
    throw new HarnessError('control.invalid', '需要非空 text');
  }
  if (typeof input.fingerprint !== 'string') {
    throw new HarnessError('control.invalid', '需要 fingerprint（打开时的文件指纹）');
  }
  const a = find(config, target);
  if (!existsSync(a.path)) {
    throw new HarnessError('control.not_found', `资产文件不在了：${rel(config, a.path)}`);
  }
  return withRsiLock(config, 'web asset save', () => {
    const before = readFileSync(a.path, 'utf8');
    if (fingerprint(before) !== input.fingerprint) {
      throw new HarnessError(
        'control.conflict',
        '资产在打开之后被改过（指纹不符）—— 重新加载后再保存',
      );
    }
    let setFingerprint: string;
    try {
      setFingerprint = discover(config, { path: a.path, text: input.text as string }).fingerprint;
    } catch (e) {
      throw new HarnessError(
        'control.invalid',
        `资产校验失败：${e instanceof Error ? e.message : String(e)}`,
      );
    }
    atomicWrite(a.path, input.text as string);
    return {
      target,
      file: rel(config, a.path),
      fingerprint: fingerprint(input.text as string),
      setFingerprint,
    };
  });
}
