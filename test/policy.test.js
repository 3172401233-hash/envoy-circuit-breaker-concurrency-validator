import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { retryBudgetCap, classifyHttpStatus } from '../src/policy.js';
import { normalizeScenario } from '../src/schema.js';

const budgetConfig = { budgetPercent: 20, minRetryConcurrency: 3 };

describe('retryBudgetCap (Envoy retry_budget 等价计算)', () => {
  it('按 active + pending 基数的百分比给上限, 并用 minRetryConcurrency 兜底', () => {
    assert.equal(retryBudgetCap({ activeRequests: 100, queuedRequests: 0, config: budgetConfig }), 20);
    assert.equal(retryBudgetCap({ activeRequests: 80, queuedRequests: 20, config: budgetConfig }), 20);
    assert.equal(retryBudgetCap({ activeRequests: 5, queuedRequests: 0, config: budgetConfig }), 3);
    assert.equal(retryBudgetCap({ activeRequests: 0, queuedRequests: 0, config: budgetConfig }), 3);
  });

  it('minRetryConcurrency=0 时严格按百分比向下取整', () => {
    const config = { budgetPercent: 50, minRetryConcurrency: 0 };
    assert.equal(retryBudgetCap({ activeRequests: 3, queuedRequests: 1, config }), 2);
    assert.equal(retryBudgetCap({ activeRequests: 0, queuedRequests: 0, config }), 0);
  });

  it('容忍空基数', () => {
    assert.equal(retryBudgetCap({ activeRequests: undefined, queuedRequests: null, config: budgetConfig }), 3);
  });
});

describe('classifyHttpStatus (响应结果归类)', () => {
  it('完整响应按状态码归类', () => {
    assert.equal(classifyHttpStatus(200, true), 'success');
    assert.equal(classifyHttpStatus(204, true), 'success');
    assert.equal(classifyHttpStatus(404, true), 'client_error');
    assert.equal(classifyHttpStatus(408, true), 'timeout');
    assert.equal(classifyHttpStatus(504, true), 'timeout');
    assert.equal(classifyHttpStatus(500, true), 'error_5xx');
    assert.equal(classifyHttpStatus(503, true), 'error_5xx');
  });

  it('complete=false 一律归为部分响应', () => {
    assert.equal(classifyHttpStatus(200, false), 'partial_response');
    assert.equal(classifyHttpStatus(503, false), 'partial_response');
  });
});

describe('normalizeScenario 输入校验与默认值', () => {
  it('补齐 Envoy 风格默认限额', () => {
    const scenario = normalizeScenario({});
    assert.equal(scenario.limits.maxConnections, 1024);
    assert.equal(scenario.limits.maxPending, 1024);
    assert.equal(scenario.limits.maxRequests, 1024);
    assert.equal(scenario.limits.maxRetries, 3);
    assert.equal(scenario.retry.enabled, false);
    assert.equal(scenario.circuit.enabled, true);
    assert.equal(scenario.circuit.tripOnHealth, true);
  });

  it('拒绝初始并发超过 maxRequests', () => {
    assert.throws(
      () => normalizeScenario({ limits: { maxRequests: 2 }, initial: { concurrency: 3 } }),
      /initial.concurrency \(3\) exceeds limits.maxRequests \(2\)/,
    );
  });

  it('拒绝初始队列超过 maxPending', () => {
    assert.throws(
      () => normalizeScenario({ limits: { maxPending: 4 }, initial: { queued: 5 } }),
      /initial.queued \(5\) exceeds limits.maxPending \(4\)/,
    );
  });

  it('拒绝初始重试超过 maxRetries 或并发', () => {
    assert.throws(
      () => normalizeScenario({ limits: { maxRetries: 2 }, initial: { retries: 3 } }),
      /initial.retries \(3\) exceeds limits.maxRetries \(2\)/,
    );
    assert.throws(
      () => normalizeScenario({ initial: { concurrency: 1, retries: 2 } }),
      /initial.retries cannot exceed initial.concurrency/,
    );
  });

  it('拒绝无法承载初始并发的连接配置', () => {
    assert.throws(
      () => normalizeScenario({
        limits: { maxConnections: 10, streamsPerConnection: 2 },
        initial: { concurrency: 5, connections: 1 },
      }),
      /need at least 3/,
    );
  });

  it('拒绝未知事件类型和缺少 requestId 的 response', () => {
    assert.throws(
      () => normalizeScenario({ events: [{ t: 0, type: 'bogus' }] }),
      /events\[0\].type must be one of/,
    );
    assert.throws(
      () => normalizeScenario({ events: [{ t: 0, type: 'response', status: 200 }] }),
      /response requires requestId/,
    );
  });

  it('把顶层 health 数组合并为 health 事件', () => {
    const scenario = normalizeScenario({
      health: [{ t: 10, healthy: false }],
      events: [{ t: 20, type: 'arrival', id: 'a1' }],
    });
    assert.equal(scenario.events.length, 2);
    assert.equal(scenario.events[0].type, 'health');
    assert.equal(scenario.events[0].healthy, false);
  });
});
