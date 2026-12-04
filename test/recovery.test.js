import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { runSimulation } from '../src/simulator.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const examplePath = path.join(testDir, '..', 'examples', 'herd-recovery.json');

function interval(report, state, start) {
  return report.circuitIntervals.find((item) => item.state === state && item.start === start);
}

describe('延迟恢复: 错误阈值 -> OPEN -> 冷却 -> 半开探测 -> CLOSED 排空队列', () => {
  it('连续错误达阈值打开; 冷却后探测成功才关闭, 排队请求在关闭时刻才准入', () => {
    const report = runSimulation({
      name: 'delayed-recovery-success-probe',
      horizonMs: 2000,
      limits: { maxConnections: 10, maxPending: 10, maxRequests: 2, maxRetries: 3 },
      retry: { enabled: false },
      circuit: {
        enabled: true,
        errorThreshold: 3,
        windowMs: 10000,
        cooldownMs: 1000,
        backoffFactor: 2,
        maxCooldownMs: 8000,
        halfOpenProbes: 1,
        probeTimeoutMs: 0,
      },
      initial: { time: 0, concurrency: 2, queued: 3, connections: 2 },
      events: [
        { t: 100, type: 'response', requestId: 'seed-active-1', status: 503 },
        { t: 200, type: 'response', requestId: 'seed-active-2', status: 503 },
        { t: 300, type: 'response', requestId: 'seed-queue-1', status: 503 },
        { t: 1200, type: 'health', healthy: true, note: '上游已恢复但冷却未结束' },
        { t: 1500, type: 'response', requestId: 'probe-1', status: 200 },
      ],
    });

    assert.ok(report.invariantPass);

    const open = interval(report, 'open', 300);
    assert.ok(open, 't=300 第三次连续错误触发 OPEN');
    assert.equal(open.end, 1300);
    assert.equal(open.end - open.start, 1000);
    assert.match(open.reason, /consecutive_errors:3/);

    const halfOpen = interval(report, 'half_open', 1300);
    assert.ok(halfOpen);
    assert.equal(halfOpen.end, 1500);

    const closed = interval(report, 'closed', 1500);
    assert.ok(closed, '探测成功后 t=1500 关闭');
    assert.match(closed.reason, /probe_success/);

    const openAction = report.actions.find((action) => action.action === 'circuit_open');
    assert.equal(openAction.t, 300);
    assert.equal(openAction.cooldownMs, 1000);

    const closeAction = report.actions.find((action) => action.action === 'circuit_closed');
    assert.equal(closeAction.t, 1500);

    const admitQueued = report.ledger.find((entry) => entry.id === 'seed-queue-3' && entry.type === 'admit');
    assert.ok(admitQueued, 'seed-queue-3 在熔断关闭前一直排队');
    assert.equal(admitQueued.t, 1500, '恢复动作发生时刻才准入');
    assert.equal(admitQueued.waitMs, 1500);

    assert.equal(report.recoveryBursts.length, 1);
    assert.equal(report.recoveryBursts[0].t, 1500);
    assert.equal(report.recoveryBursts[0].drainAdmitted, 1);
  });

  it('探测失败 -> 以指数退避重开, 第二次探测成功后恢复', () => {
    const report = runSimulation({
      name: 'delayed-recovery-failed-probe-backoff',
      horizonMs: 4500,
      limits: { maxConnections: 10, maxPending: 10, maxRequests: 2, maxRetries: 3 },
      retry: { enabled: false },
      circuit: {
        enabled: true,
        errorThreshold: 3,
        windowMs: 10000,
        cooldownMs: 1000,
        backoffFactor: 2,
        maxCooldownMs: 8000,
        halfOpenProbes: 1,
        probeTimeoutMs: 0,
      },
      initial: { time: 0, concurrency: 2, queued: 3, connections: 2 },
      events: [
        { t: 100, type: 'response', requestId: 'seed-active-1', status: 503 },
        { t: 200, type: 'response', requestId: 'seed-active-2', status: 503 },
        { t: 300, type: 'response', requestId: 'seed-queue-1', status: 503 },
        { t: 1400, type: 'response', requestId: 'probe-1', status: 503 },
        { t: 3600, type: 'response', requestId: 'probe-2', status: 200 },
      ],
    });

    const firstOpen = interval(report, 'open', 300);
    assert.equal(firstOpen.end, 1300, '首次冷却 1000ms');

    const firstHalf = interval(report, 'half_open', 1300);
    assert.equal(firstHalf.end, 1400, '探测在 1400 失败');

    const secondOpen = interval(report, 'open', 1400);
    assert.ok(secondOpen, '探测失败立即重开');
    assert.equal(secondOpen.end, 3400);
    assert.equal(secondOpen.end - secondOpen.start, 2000, '退避翻倍到 2000ms');
    assert.match(secondOpen.reason, /probe_failed/);

    const secondHalf = interval(report, 'half_open', 3400);
    assert.equal(secondHalf.end, 3600);

    const reopen = report.actions.find((action) => action.action === 'circuit_reopened');
    assert.equal(reopen.t, 1400);
    assert.equal(reopen.cooldownMs, 2000);
    assert.equal(reopen.level, 1);

    const admitQueued = report.ledger.find((entry) => entry.id === 'seed-queue-3' && entry.type === 'admit');
    assert.equal(admitQueued.t, 3600, '延迟恢复完成后才排空');
    assert.equal(admitQueued.waitMs, 3600);
    assert.equal(report.stats.circuitReopens, 1);
    assert.equal(report.stats.circuitCloses, 1);
  });

  it('显式端点不健康事件可立即打开熔断 (tripOnHealth 默认开启)', () => {
    const report = runSimulation({
      name: 'health-driven-open',
      horizonMs: 800,
      limits: { maxConnections: 5, maxPending: 5, maxRequests: 5, maxRetries: 2 },
      circuit: { enabled: true, cooldownMs: 200, backoffFactor: 2, maxCooldownMs: 1000, halfOpenProbes: 1 },
      events: [
        { t: 50, type: 'health', healthy: false },
        { t: 300, type: 'response', requestId: 'probe-1', status: 200 },
      ],
    });

    const open = interval(report, 'open', 50);
    assert.ok(open);
    assert.equal(open.end, 250);
    assert.equal(open.reason, 'endpoint_unhealthy');
    assert.ok(interval(report, 'half_open', 250));
    assert.ok(interval(report, 'closed', 300));
  });

  it('端到端示例: 恢复瞬间放大被限额约束, 区间/队列/动作完整输出', () => {
    const scenario = JSON.parse(readFileSync(examplePath, 'utf8'));
    const report = runSimulation(scenario);

    assert.ok(report.invariantPass, JSON.stringify(report.invariants));

    assert.equal(report.peaks.active, scenario.limits.maxRequests);
    assert.equal(report.peaks.queued, scenario.limits.maxPending);
    assert.ok(report.peaks.connections <= scenario.limits.maxConnections);
    assert.ok(report.peaks.activeRetries <= scenario.limits.maxRetries);

    const openIntervals = report.circuitIntervals.filter((item) => item.state === 'open');
    assert.equal(openIntervals.length, 2, '两次 OPEN 区间: 错误跳闸 + 探测超时退避重开');
    assert.deepEqual(openIntervals.map((item) => [item.start, item.end]), [[450, 2450], [3450, 7450]]);

    const finalSegment = report.circuitIntervals.at(-1);
    assert.equal(finalSegment.state, 'closed');
    assert.equal(finalSegment.start, 7462);

    assert.equal(report.recoveryBursts.length, 1);
    const burst = report.recoveryBursts[0];
    assert.equal(burst.t, 7462);
    assert.equal(burst.queuedBefore, 64);
    assert.equal(burst.drainAdmitted, 32, '恢复同一时刻准入数恰好被 maxRequests 封顶');
    assert.equal(burst.drainAdmitted, report.peaks.sameTimeAdmits);
    assert.ok(burst.drainAdmitted <= scenario.limits.maxRequests);

    const pendingOverflow = report.ledger.find((entry) => entry.id === 'in-a-19' && entry.type === 'reject');
    assert.ok(pendingOverflow);
    assert.equal(pendingOverflow.code, 'pending_open');
    assert.equal(pendingOverflow.t, 393);

    const openReject = report.ledger.find((entry) => entry.id === 'in-open-1' && entry.type === 'reject');
    assert.equal(openReject.code, 'circuit_open');
    assert.equal(openReject.t, 1200);

    const probeTimeout = report.ledger.find((entry) => entry.id === 'probe-1' && entry.type === 'release');
    assert.equal(probeTimeout.outcome, 'timeout');
    assert.equal(probeTimeout.t, 3450);

    const probeSuccess = report.ledger.find((entry) => entry.id === 'probe-2' && entry.type === 'release');
    assert.equal(probeSuccess.outcome, 'success');
    assert.equal(probeSuccess.t, 7462);

    assert.equal(report.stats.admitted, report.stats.released, '所有准入请求最终都被释放/终结, 账务闭合');
    assert.equal(report.queueFinal.length, 0, '12s  horizon 内队列被多波排空');

    const recoveryActions = report.actions.filter((action) =>
      ['circuit_open', 'half_open_start', 'circuit_reopened', 'circuit_closed', 'recovery_drain'].includes(action.action),
    );
    assert.ok(recoveryActions.length >= 6);
  });
});
