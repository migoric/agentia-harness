import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { discoverAssets } from '../../src/assets/discover.ts';
import { loadConfig } from '../../src/config/index.ts';
import { fileOfTarget, matchesProtect, protectedReason } from '../../src/rsi/propose/protect.ts';

/**
 * `rsi.protect` 的判定。
 *
 * 这条边界的价值全在「它是**配置**而不是文档」：RSI 改的是人的工作成果，
 * 而「这份由人维护」这件事，提案器既看不到也不该猜。所以测三件事：
 * 两种写法都认、不认识的写法**不**悄悄生效、命中时给出能进记录的理由。
 */
function project(protect?: readonly string[]): { root: string; assetsFile: string } {
  const root = mkdtempSync(join(tmpdir(), 'harness-protect-'));
  mkdirSync(join(root, 'skills', 'policy_faq'), { recursive: true });
  mkdirSync(join(root, 'agents'), { recursive: true });
  writeFileSync(
    join(root, 'harness.config.json'),
    JSON.stringify({ appName: 'p', ...(protect === undefined ? {} : { rsi: { protect } }) }),
    'utf8',
  );
  writeFileSync(
    join(root, 'agents', 'main.md'),
    '---\nname: main\nversion: 1\ndescription: 主 agent\n---\n你是执行者。\n',
    'utf8',
  );
  const skillFile = join(root, 'skills', 'policy_faq', 'SKILL.md');
  writeFileSync(
    skillFile,
    '---\nname: policy_faq\nversion: 1\ndescription: 政策问答\n---\n只答政策。\n',
    'utf8',
  );
  return { root, assetsFile: skillFile };
}

const assetsOf = (root: string) =>
  discoverAssets({ skills: join(root, 'skills'), agents: join(root, 'agents') });

describe('rsi.protect', () => {
  it('目标写法 `agent:main` 命中', () => {
    const { root } = project(['agent:main']);
    const config = loadConfig(root);
    assert.equal(
      protectedReason(config, assetsOf(root), 'agent:main'),
      '目标 agent:main 在 rsi.protect 里（"agent:main"）—— 这份资产由人维护，RSI 不改',
    );
    assert.equal(protectedReason(config, assetsOf(root), 'skill:policy_faq'), undefined);
  });

  it('路径写法 `agents/main.md` 命中（含 `./` 前缀）', () => {
    const { root } = project(['./agents/main.md']);
    const config = loadConfig(root);
    assert.notEqual(protectedReason(config, assetsOf(root), 'agent:main'), undefined);
  });

  it('技能目录写法 `skills/policy_faq/SKILL.md` 命中', () => {
    const { root } = project(['skills/policy_faq/SKILL.md']);
    const config = loadConfig(root);
    assert.notEqual(protectedReason(config, assetsOf(root), 'skill:policy_faq'), undefined);
  });

  it('没配 protect ⇒ 什么都不拦（缺省不改变既有工程的行为）', () => {
    const { root } = project();
    const config = loadConfig(root);
    assert.equal(protectedReason(config, assetsOf(root), 'agent:main'), undefined);
  });

  it('通配符不生效：`skill:policy_*` 是字面量，不是模式', () => {
    const { root } = project(['skill:policy_*']);
    assert.equal(
      matchesProtect('skill:policy_*', { target: 'skill:policy_faq', file: '' }, root),
      false,
    );
  });

  it('目标不在资产集里 ⇒ 不拦（由下游按「未知目标」处理，不在这里猜）', () => {
    const { root } = project(['agent:main']);
    const config = loadConfig(root);
    assert.equal(protectedReason(config, assetsOf(root), 'skill:nope'), undefined);
  });

  it('fileOfTarget 指向真实源文件（待批记录靠它决定写哪个文件）', () => {
    const { root, assetsFile } = project();
    assert.equal(fileOfTarget(assetsOf(root), 'skill:policy_faq'), assetsFile);
    assert.equal(fileOfTarget(assetsOf(root), 'skill:missing'), undefined);
  });

  it('配置拼错键要炸（`protected` 静默不生效等于保护不存在）', () => {
    const root = mkdtempSync(join(tmpdir(), 'harness-protect-bad-'));
    writeFileSync(
      join(root, 'harness.config.json'),
      JSON.stringify({ rsi: { protected: ['agent:main'] } }),
      'utf8',
    );
    assert.throws(() => loadConfig(root), /protect|不认识的键/);
  });

  it('protect 必须是字符串数组', () => {
    const root = mkdtempSync(join(tmpdir(), 'harness-protect-type-'));
    writeFileSync(
      join(root, 'harness.config.json'),
      JSON.stringify({ rsi: { protect: 'agent:main' } }),
      'utf8',
    );
    assert.throws(() => loadConfig(root), /字符串数组/);
  });
});
