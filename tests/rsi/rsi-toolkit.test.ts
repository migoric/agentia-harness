import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ToolStubAsset } from '../../src/assets/tool-stub.ts';
import type { AgentAsset, AssetSet, SkillAsset } from '../../src/assets/types.ts';
import { toolkitOf } from '../../src/rsi/propose/toolkit.ts';

/**
 * 工具边界回灌 —— 2026-11-30 真机那次「提案写了一个不存在的工具」的回归测试。
 *
 * 这组断言只盯一件事：**提示词里出现的名字必须是装配期真会出现的那些**。
 * 多一个（编的）会让用例假失败，少一个（漏的）会让模型以为不能用而绕开。
 */

function skill(over: Partial<SkillAsset> = {}): SkillAsset {
  return {
    kind: 'skill',
    name: 'lookup_invoice',
    version: '1',
    description: 'd',
    body: 'b',
    fingerprint: 'f',
    path: '/x/lookup_invoice.md',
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

function agent(over: Partial<AgentAsset> = {}): AgentAsset {
  return {
    kind: 'agent',
    name: 'billing',
    version: '1',
    description: 'd',
    body: 'b',
    fingerprint: 'f',
    path: '/x/billing.md',
    model: undefined,
    tools: [],
    toolsDeclared: false,
    businessTools: [],
    businessToolsDeclared: false,
    maxIterations: undefined,
    policyFields: {},
    retired: false,
    referencesOnDemand: false,
    maxCostUsd: undefined,
    subagents: [],
    ...over,
  };
}

function set(over: Partial<AssetSet> = {}): AssetSet {
  return { skills: [], agents: [], fingerprint: 'F', ...over };
}

/** 最小工具桩夹具 —— `toolkitOf` 只读 `name`，其余字段补齐是为了类型诚实 */
function stub(name = 'refund_order'): ToolStubAsset {
  return {
    name,
    description: '',
    inputSchema: undefined,
    returns: '',
    effects: [],
    notFound: undefined,
    normalize: {},
    approval: undefined,
    latencyMs: 0,
    fingerprint: 's',
    path: '/x/refund_order.json',
  };
}

describe('toolkitOf（回灌给提案器的工具边界）', () => {
  it('agent 没写 tools ⇒ 挂全部技能（与 run/tools.ts 的缺省一致）', () => {
    const a = agent();
    const t = toolkitOf(
      set({ skills: [skill(), skill({ name: 'issue_refund' })], agents: [a] }),
      a,
    );
    assert.deepEqual([...t.names].sort(), ['issue_refund', 'lookup_invoice']);
    assert.match(t.source, /没写 tools/);
  });

  it('agent 写了 tools ⇒ 只给写了的，外加 subagents 与工具桩', () => {
    const a = agent({ tools: ['lookup_invoice'], toolsDeclared: true, subagents: ['auditor'] });
    const t = toolkitOf(
      set({
        skills: [skill(), skill({ name: 'issue_refund' })],
        agents: [a],
        stubs: [stub()],
      }),
      a,
    );
    assert.deepEqual([...t.names].sort(), ['auditor', 'lookup_invoice', 'refund_order']);
    assert.match(t.source, /tools 清单/);
  });

  it('退役的技能不进清单（它在装配期也不进工具表）', () => {
    const a = agent();
    const t = toolkitOf(
      set({ skills: [skill(), skill({ name: 'old', retired: true })], agents: [a] }),
      a,
    );
    assert.deepEqual(t.names, ['lookup_invoice']);
  });

  it('tools 里点了一个不存在的名字 ⇒ 不出现（写了也调不到）', () => {
    const a = agent({ tools: ['lookup_invoice', 'draft_report'], toolsDeclared: true });
    const t = toolkitOf(set({ skills: [skill()], agents: [a] }), a);
    assert.deepEqual(t.names, ['lookup_invoice']);
  });

  it('技能：只给可委派的子技能 + 业务工具（技能的 tools 管的是子技能）', () => {
    const s = skill({ tools: ['issue_refund'] });
    const t = toolkitOf(
      set({
        skills: [s, skill({ name: 'issue_refund' })],
        stubs: [stub()],
      }),
      s,
    );
    assert.deepEqual([...t.names].sort(), ['issue_refund', 'refund_order']);
    assert.match(t.source, /子技能/);
  });

  it('两层都没有工具 ⇒ 空清单（提示词要明说「一个都没有」）', () => {
    const s = skill();
    assert.deepEqual(toolkitOf(set({ skills: [s] }), s).names, []);
  });
});
