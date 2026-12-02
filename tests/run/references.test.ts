import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { scriptedClient } from '@migor/agentia';
import { discoverAssets } from '../../src/assets/discover.ts';
import type { SkillAsset } from '../../src/assets/types.ts';
import { loadConfig } from '../../src/config/index.ts';
import { HarnessError } from '../../src/errors.ts';
import { referenceTool, splitReferences } from '../../src/run/assembly/references.ts';
import { createRunner } from '../../src/run/runner.ts';
import { buildSkillTools } from '../../src/run/assembly/tools.ts';

/**
 * 三阶段加载的第三层 —— 参考段按需加载。
 *
 * 被守住的几件事：
 * - 切分：`## 参考：名` 整段出 system、只留索引行；下一个标题（一二级都算）截止；重名拒装；
 * - 工具：按名取原文，没这个名字就抛（不猜、不模糊匹配）；
 * - frontmatter：`retired` / `references` 只认白名单值，写错就 asset.invalid（静默当关最害人）；
 * - 装配：退役技能不进工具表；`load_reference` 与既有名字撞车要在装配期炸，不是运行期；
 * - 全链路：开了 on-demand 的技能，参考正文不进子循环 system，模型调 load_reference 才拿得到。
 */

const USAGE = {
  input_tokens: 10,
  output_tokens: 5,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
};

function endTurn(text: string) {
  return {
    id: 'm',
    model: 'claude-opus-5',
    stop_reason: 'end_turn',
    usage: USAGE,
    content: [{ type: 'text', text }],
  };
}

function toolUse(name: string, input: unknown) {
  return {
    id: 'm',
    model: 'claude-opus-5',
    stop_reason: 'tool_use',
    usage: USAGE,
    content: [{ type: 'tool_use', id: `tu_${name}`, name, input }],
  };
}

function skill(over: Partial<SkillAsset> = {}): SkillAsset {
  return {
    kind: 'skill',
    name: 's',
    version: '1',
    description: 'd',
    body: '正文',
    fingerprint: 'f',
    path: '/x/s.md',
    model: undefined,
    tools: [],
    toolsDeclared: false,
    businessTools: [],
    businessToolsDeclared: false,
    maxIterations: undefined,
    policyFields: {},
    retired: false,
    referencesOnDemand: false,
    ...over,
  };
}

function workspace(): string {
  return mkdtempSync(join(tmpdir(), 'harness-references-'));
}

function write(root: string, rel: string, text: string): void {
  const p = join(root, rel);
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, text, 'utf8');
}

function invalid(fn: () => unknown, pattern: RegExp): void {
  assert.throws(
    fn,
    (e) => e instanceof HarnessError && e.code === 'asset.invalid' && pattern.test(e.message),
  );
}

describe('splitReferences：参考段出 system、只留索引行', () => {
  it('没有参考段 ⇒ 原样返回', () => {
    const body = '你是查询器。\n\n## 用法\n直接查。';
    assert.deepEqual(splitReferences(body), { system: body, references: [] });
  });

  it('参考段整段抽离，system 里只剩一行索引', () => {
    const { system, references } = splitReferences(
      '你是查询器。\n\n## 参考：字段表\n字段 A 是编号。\n字段 B 是名称。',
    );
    assert.equal(references.length, 1);
    assert.match(references[0]?.content ?? '', /^## 参考：字段表\n字段 A 是编号。/);
    assert.ok(!system.includes('字段 A 是编号'), '参考正文不该留在常驻 system 里');
    assert.match(system, /- 参考「字段表」：需要时调用 load_reference，name="字段表"。/);
  });

  it('下一个标题（一二级都算）截止参考段，后续内容回 system', () => {
    const { system, references } = splitReferences(
      '开头。\n\n## 参考：规范\n规范原文。\n\n## 用法\n正文继续。\n\n# 附\n尾。\n\n## 参考：示例\n例子。',
    );
    assert.deepEqual(
      references.map((r) => r.name),
      ['规范', '示例'],
    );
    assert.ok(system.includes('## 用法\n正文继续。'), '普通段落必须留在 system 里');
    assert.ok(!system.includes('规范原文。') && !system.includes('例子。'));
  });

  it('重名参考段 ⇒ asset.invalid（按名取，重名会让模型随机拿到一段）', () => {
    invalid(() => splitReferences('## 参考：甲\n一\n\n## 参考：甲\n二'), /参考段重名「甲」/);
  });
});

describe('referenceTool：按名取原文，没这个名字就抛', () => {
  const tool = referenceTool([{ name: '字段表', content: '## 参考：字段表\n字段 A 是编号。' }]);

  it('命中 ⇒ 返回段原文', async () => {
    assert.equal(await tool.run({ name: '字段表' }, undefined), '## 参考：字段表\n字段 A 是编号。');
  });

  it('未名 ⇒ 抛错并列出可用名（不猜）', async () => {
    await assert.rejects(
      async () => {
        await tool.run({ name: '不存在' }, undefined);
      },
      (e: unknown) =>
        e instanceof HarnessError &&
        e.code === 'asset.invalid' &&
        /可用：\["字段表"\]|可用："字段表"/.test(e.message),
    );
  });
});

describe('frontmatter 布尔字段：只认白名单值', () => {
  function setWith(skillMd: string) {
    const root = workspace();
    write(root, 'skills/s/SKILL.md', skillMd);
    return discoverAssets({ skills: join(root, 'skills'), agents: join(root, 'agents') });
  }

  const md = (extra: string) => `---\nname: s\ndescription: d\n${extra}---\n正文\n`;

  it('retired: true / false / 缺省', () => {
    assert.equal(setWith(md('retired: true\n')).skills[0]?.retired, true);
    assert.equal(setWith(md('retired: false\n')).skills[0]?.retired, false);
    assert.equal(setWith(md('')).skills[0]?.retired, false);
  });

  it('references: on-demand / off / 缺省', () => {
    assert.equal(setWith(md('references: on-demand\n')).skills[0]?.referencesOnDemand, true);
    assert.equal(setWith(md('references: off\n')).skills[0]?.referencesOnDemand, false);
    assert.equal(setWith(md('')).skills[0]?.referencesOnDemand, false);
  });

  it('写错值 ⇒ asset.invalid（静默当关会让作者以为开了）', () => {
    invalid(() => setWith(md('retired: maybe\n')), /retired 只能是/);
    invalid(() => setWith(md('references: sometimes\n')), /references 只能是/);
  });
});

describe('buildSkillTools：退役与参考段的装配期规则', () => {
  it('退役的技能不进工具表', () => {
    const tools = buildSkillTools([skill({ name: 'a' }), skill({ name: 'b', retired: true })]);
    assert.deepEqual(
      tools.map((t) => t.name),
      ['a'],
    );
  });

  it('开了 on-demand 又占用了 load_reference 这个名字 ⇒ 装配期就炸', () => {
    const body = '正文。\n\n## 参考：表\n内容。';
    invalid(
      () => buildSkillTools([skill({ name: 'load_reference', body, referencesOnDemand: true })]),
      /重名会让模型随机选/,
    );
    invalid(
      () =>
        buildSkillTools([
          skill({ name: 's', body, tools: ['load_reference'], referencesOnDemand: true }),
        ]),
      /重名会让模型随机选/,
    );
  });
});

describe('全链路：参考正文不进 system，模型调 load_reference 才拿得到', () => {
  it('子循环 system 只有索引行；load_reference 返回的原文进下一轮请求', async () => {
    const root = workspace();
    write(root, 'agents/main.md', '---\ndescription: 主 agent\n---\n你是执行者。\n');
    write(
      root,
      'skills/lookup/SKILL.md',
      '---\nname: lookup\ndescription: 查字段\nreferences: on-demand\n---\n你是查询器。\n\n## 参考：字段表\n字段 A 是编号。\n',
    );
    const config = loadConfig(root);
    const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });
    const runner = createRunner(config, assets, undefined, false);

    const seen: string[] = [];
    const client = scriptedClient([
      toolUse('lookup', { task: '查字段 A' }),
      (params: unknown) => {
        const wire = JSON.stringify(params);
        seen.push(wire);
        assert.ok(wire.includes('参考「字段表」'), '子循环 system 里得有索引行');
        assert.ok(!wire.includes('字段 A 是编号'), '参考正文不该常驻子循环 system');
        return toolUse('load_reference', { name: '字段表' });
      },
      (params: unknown) => {
        seen.push(JSON.stringify(params));
        assert.ok(seen[1]?.includes('字段 A 是编号'), 'load_reference 的原文要进下一轮请求');
        return endTurn('字段 A 是编号。');
      },
      endTurn('结论：已查到'),
    ]);

    const out = await runner.run('查一下', { client });
    assert.equal(out.text, '结论：已查到');
    assert.equal(seen.length, 2, '脚本应恰好走两步子循环：要参考 → 拿参考后作答');
  });
});
