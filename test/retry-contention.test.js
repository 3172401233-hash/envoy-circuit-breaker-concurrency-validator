import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runSimulation } from '../src/simulator.js';

const noCircuit = { enabled: false };
const generousRetry = {
  enabled: true,
  maxAttempts: 3,
  backoffMs: 10,
  backoffFactor: 1,
  budgetPercent: 100,
  minRetryConcurrency: 0,
  enforceBudget: true,
};

function findLedger(report, id, type) {
  return report.ledger.find((entry) => entry.id === id && entry.type === type);
}

describe('重试竞争: maxRetries 硬上限与 retry budget', () => {
  it('多个失败同时触发重试时, maxRetries 硬上限优先拒绝多余重试', () => {
    const report = runSimulation({
      name: 'retry-hard-cap',
      horizonMs: 300,
      limits: { maxConnections: 20, maxPending: 10, maxRequests: 20, maxRetries: 2 },
      retry: { ...generousRetry, budgetPercent: 50, minRetryConcurrency: 1, maxAttempts: 2 },
      circuit: noCircuit,
      initial: { time: 0, concurrency: 8, queued: 0, retries: 0, connections: 8 },
      events: [
        { t: 0, type: 'arrival', id: 'p1' },
        { t: 0, type: 'arrival', id: 'p2' },
        { t: 0, type: 'arrival', id: 'p3' },
        { t: 10, type: 'response', requestId: 'p1', status: 503 },
        { t: 10, type: 'response', requestId: 'p2', status: 503 },
        { t: 10, type: 'response', requestId: 'p3', status: 503 },
      ],
    });

    assert.ok(report.invariantPass);
    assert.equal(report.peaks.activeRetries, 2, '在途重试峰值被 maxRetries=2 封死');
    assert.equal(report.stats.retriesAdmitted, 2);
    assert.equal(report.stats.overflow.maxRetries, 1);
    assert.equal(report.stats.overflow.retryBudget, 0);

    const rejectedRetry = findLedger(report, 'p3#retry2', 'reject');
    assert.ok(rejectedRetry);
    assert.equal(rejectedRetry.code, 'retry_open');
    assert.equal(rejectedRetry.blockedBy, 'maxRetries');

    assert.ok(findLedger(report, 'p1#retry2', 'admit'));
    assert.ok(findLedger(report, 'p2#retry2', 'admit'));

    const parent = report.requests.find((request) => request.id === 'p3');
    assert.equal(parent.terminalReason, 'retry_open', '被拒绝重试的父请求终结为溢出');
  });

  it('retry budget 按 active+pending 基数限流, 超出预算的重试被拒绝', () => {
    const report = runSimulation({
      name: 'retry-budget-cap',
      horizonMs: 300,
      limits: { maxConnections: 20, maxPending: 10, maxRequests: 20, maxRetries: 10 },
      retry: { ...generousRetry, budgetPercent: 10, minRetryConcurrency: 0, maxAttempts: 2 },
      circuit: noCircuit,
      initial: { time: 0, concurrency: 10, queued: 0, connections: 10 },
      events: [
        { t: 0, type: 'arrival', id: 'p1' },
        { t: 0, type: 'arrival', id: 'p2' },
        { t: 0, type: 'arrival', id: 'p3' },
        { t: 0, type: 'arrival', id: 'p4' },
        { t: 0, type: 'arrival', id: 'p5' },
        { t: 10, type: 'response', requestId: 'p1', status: 503 },
        { t: 10, type: 'response', requestId: 'p2', status: 503 },
        { t: 10, type: 'response', requestId: 'p3', status: 503 },
        { t: 10, type: 'response', requestId: 'p4', status: 503 },
        { t: 10, type: 'response', requestId: 'p5', status: 503 },
      ],
    });

    assert.ok(report.invariantPass);
    assert.equal(report.peaks.activeRetries, 1, '基数 10 -> 预算 floor(10*10%)=1');
    assert.equal(report.stats.retriesAdmitted, 1);
    assert.equal(report.stats.overflow.retryBudget, 4);
    assert.equal(report.stats.overflow.maxRetries, 0);

    for (const id of ['p2#retry2', 'p3#retry2', 'p4#retry2', 'p5#retry2']) {
      const rejection = findLedger(report, id, 'reject');
      assert.ok(rejection, `${id} 应被预算拒绝`);
      assert.equal(rejection.code, 'retry_budget');
    }
  });

  it('重试与新请求竞争 maxRequests 槽位, 槽位释放后 FIFO 准入并重试链继续', () => {
    const report = runSimulation({
      name: 'retry-contention-fifo',
      horizonMs: 400,
      limits: { maxConnections: 5, maxPending: 5, maxRequests: 2, maxRetries: 5 },
      retry: { enabled: true, maxAttempts: 3, backoffMs: 100, backoffFactor: 2, budgetPercent: 100, minRetryConcurrency: 0 },
      circuit: noCircuit,
      initial: { time: 0, concurrency: 2, queued: 0, connections: 2 },
      events: [
        { t: 10, type: 'response', requestId: 'seed-active-1', status: 503 },
        { t: 15, type: 'arrival', id: 'c' },
        { t: 120, type: 'response', requestId: 'c', status: 200 },
        { t: 140, type: 'response', requestId: 'seed-active-1#retry2', status: 503 },
      ],
    });

    assert.ok(report.invariantPass);

    const firstRetryQueue = findLedger(report, 'seed-active-1#retry2', 'queue');
    assert.ok(firstRetryQueue, 't=110 重试到期时并发仍满, 进入 pending 队列');
    assert.equal(firstRetryQueue.t, 110);
    assert.equal(firstRetryQueue.blockedBy, 'maxRequests');

    const firstRetryAdmit = findLedger(report, 'seed-active-1#retry2', 'admit');
    assert.ok(firstRetryAdmit, 't=120 c 完成释放槽位后重试按 FIFO 准入');
    assert.equal(firstRetryAdmit.t, 120);
    assert.equal(firstRetryAdmit.kind, 'retry');
    assert.equal(firstRetryAdmit.waitMs, 10);

    const secondRetryAdmit = findLedger(report, 'seed-active-1#retry3', 'admit');
    assert.ok(secondRetryAdmit, '第二次重试失败后按退避链调度第 3 次尝试');
    assert.equal(secondRetryAdmit.t, 340);
    assert.equal(secondRetryAdmit.attempt, 3);

    const scheduled = report.actions.filter((action) => action.action === 'retry_scheduled');
    assert.equal(scheduled.length, 2);
    assert.equal(report.peaks.activeRetries, 1);
  });
});

describe('部分响应与连接关闭的重试处理', () => {
  it('默认策略下部分响应不触发重试, 并关闭对应连接', () => {
    const report = runSimulation({
      name: 'partial-no-retry-default',
      horizonMs: 100,
      limits: { maxConnections: 5, maxPending: 5, maxRequests: 5, maxRetries: 3 },
      retry: { enabled: true, maxAttempts: 2, backoffMs: 10 },
      circuit: noCircuit,
      events: [
        { t: 0, type: 'arrival', id: 'p-partial' },
        { t: 10, type: 'response', requestId: 'p-partial', status: 200, complete: false },
      ],
    });

    const release = findLedger(report, 'p-partial', 'release');
    assert.equal(release.outcome, 'partial_response');
    assert.equal(report.stats.retriesScheduled, 0);
    assert.ok(report.actions.some((action) => action.action === 'retry_skipped_partial' && action.requestId === 'p-partial'));
    assert.equal(report.closedConnections.length, 1);
    assert.equal(report.closedConnections[0].reason, 'partial-response-truncated');
    assert.ok(report.invariantPass);
  });

  it('显式开启 retryPartial 后部分响应可重试', () => {
    const report = runSimulation({
      name: 'partial-retry-opt-in',
      horizonMs: 100,
      limits: { maxConnections: 5, maxPending: 5, maxRequests: 5, maxRetries: 3 },
      retry: { enabled: true, maxAttempts: 2, backoffMs: 10, retryPartial: true },
      circuit: noCircuit,
      events: [
        { t: 0, type: 'arrival', id: 'p-partial' },
        { t: 10, type: 'response', requestId: 'p-partial', status: 200, complete: false },
      ],
    });

    assert.equal(report.stats.retriesScheduled, 1);
    const retryAdmit = findLedger(report, 'p-partial#retry2', 'admit');
    assert.ok(retryAdmit);
    assert.equal(retryAdmit.t, 20);
    assert.notEqual(retryAdmit.connectionId, 'cx-001', '原连接已因部分响应关闭, 重试使用新连接');
  });

  it('响应前连接关闭视为可重试错误, 重试经连接池重建后准入', () => {
    const report = runSimulation({
      name: 'close-before-response-retry',
      horizonMs: 100,
      limits: { maxConnections: 5, maxPending: 5, maxRequests: 5, maxRetries: 3 },
      retry: { enabled: true, maxAttempts: 2, backoffMs: 10 },
      circuit: noCircuit,
      events: [
        { t: 0, type: 'arrival', id: 'p-close' },
        { t: 10, type: 'close', connectionId: 'cx-001', reason: 'connection-reset' },
      ],
    });

    const release = findLedger(report, 'p-close', 'release');
    assert.equal(release.outcome, 'connection_closed');
    assert.equal(report.stats.retriesScheduled, 1);

    const retryAdmit = findLedger(report, 'p-close#retry2', 'admit');
    assert.ok(retryAdmit);
    assert.equal(retryAdmit.t, 20);
    assert.equal(retryAdmit.connectionId, 'cx-002');

    const rebuild = report.actions.find(
      (action) => action.action === 'connection_created' && action.reason === 'pool-rebuild-after-close',
    );
    assert.ok(rebuild);
    assert.ok(report.invariantPass);
  });

  it('重试预算关闭时仅受 maxRetries 约束', () => {
    const report = runSimulation({
      name: 'budget-disabled',
      horizonMs: 200,
      limits: { maxConnections: 10, maxPending: 10, maxRequests: 10, maxRetries: 3 },
      retry: { enabled: true, maxAttempts: 2, backoffMs: 10, enforceBudget: false, budgetPercent: 1, minRetryConcurrency: 0 },
      circuit: noCircuit,
      events: [
        { t: 0, type: 'arrival', id: 'p1' },
        { t: 0, type: 'arrival', id: 'p2' },
        { t: 0, type: 'arrival', id: 'p3' },
        { t: 0, type: 'arrival', id: 'p4' },
        { t: 10, type: 'response', requestId: 'p1', status: 503 },
        { t: 10, type: 'response', requestId: 'p2', status: 503 },
        { t: 10, type: 'response', requestId: 'p3', status: 503 },
        { t: 10, type: 'response', requestId: 'p4', status: 503 },
      ],
    });

    assert.equal(report.peaks.activeRetries, 3);
    assert.equal(report.stats.overflow.maxRetries, 1);
    assert.equal(report.stats.overflow.retryBudget, 0);
  });
});
