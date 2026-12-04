import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runSimulation } from '../src/simulator.js';

const circuitOff = { enabled: false };

function ledgerEntry(report, id, type, t) {
  return report.ledger.find((entry) => entry.id === id && entry.type === type && (t === undefined || entry.t === t));
}

describe('并发边界: maxRequests / pending / connections', () => {
  it('恰好等于 maxRequests 时新请求排队, 释放后按 FIFO 准入', () => {
    const report = runSimulation({
      name: 'rq-boundary-fifo',
      horizonMs: 500,
      limits: { maxConnections: 4, maxPending: 5, maxRequests: 2, maxRetries: 2 },
      circuit: circuitOff,
      initial: { time: 0, concurrency: 2, queued: 0, connections: 2 },
      events: [
        { t: 10, type: 'arrival', id: 'c' },
        { t: 20, type: 'arrival', id: 'd' },
        { t: 30, type: 'response', requestId: 'seed-active-1', status: 200 },
        { t: 40, type: 'response', requestId: 'seed-active-2', status: 200 },
      ],
    });

    assert.ok(report.invariantPass, JSON.stringify(report.invariants));
    assert.equal(report.peaks.active, 2);
    assert.equal(report.peaks.queued, 2);

    const queueC = ledgerEntry(report, 'c', 'queue', 10);
    assert.ok(queueC, 'c 在 t=10 因 maxRequests 打满入队');
    assert.equal(queueC.blockedBy, 'maxRequests');

    assert.ok(ledgerEntry(report, 'd', 'queue', 20));

    const admitC = ledgerEntry(report, 'c', 'admit', 30);
    assert.ok(admitC, 'c 在 t=30 第一个槽位释放时准入');
    assert.equal(admitC.waitMs, 20);
    assert.equal(admitC.connectionId, 'seed-cx-1', '复用刚释放的保活连接');

    const admitD = ledgerEntry(report, 'd', 'admit', 40);
    assert.ok(admitD, 'd 在 t=40 按 FIFO 准入');
    assert.equal(admitD.waitMs, 20);

    const admitOrder = report.ledger
      .filter((entry) => entry.type === 'admit' && (entry.id === 'c' || entry.id === 'd'))
      .map((entry) => entry.id);
    assert.deepEqual(admitOrder, ['c', 'd']);

    assert.equal(report.queueFinal.length, 0);
  });

  it('队列达到 maxPending 后溢出拒绝, 记录 pending_open 与绑定约束', () => {
    const report = runSimulation({
      name: 'pending-boundary-overflow',
      horizonMs: 300,
      limits: { maxConnections: 4, maxPending: 2, maxRequests: 2, maxRetries: 2 },
      circuit: circuitOff,
      initial: { time: 0, concurrency: 2, queued: 0, connections: 2 },
      events: [
        { t: 10, type: 'arrival', id: 'c' },
        { t: 20, type: 'arrival', id: 'd' },
        { t: 30, type: 'arrival', id: 'e' },
        { t: 40, type: 'arrival', id: 'f' },
      ],
    });

    assert.equal(report.peaks.queued, 2, '队列峰值恰好等于 maxPending');
    assert.ok(report.invariantPass);

    const rejectE = ledgerEntry(report, 'e', 'reject', 30);
    const rejectF = ledgerEntry(report, 'f', 'reject', 40);
    assert.ok(rejectE && rejectF);
    assert.equal(rejectE.code, 'pending_open');
    assert.equal(rejectE.blockedBy, 'maxRequests');
    assert.equal(rejectF.code, 'pending_open');

    assert.equal(report.stats.overflow.pending, 2);
    assert.equal(report.stats.overflow.maxRequests, 2);
    assert.equal(report.stats.rejected, 2);
    assert.deepEqual(report.queueFinal.map((item) => item), ['c', 'd']);
  });

  it('maxConnections 打满时请求排队; 连接关闭后连接池重建并放行队首', () => {
    const report = runSimulation({
      name: 'cx-boundary-rebuild',
      horizonMs: 300,
      limits: { maxConnections: 2, maxPending: 5, maxRequests: 10, maxRetries: 2 },
      circuit: circuitOff,
      initial: { time: 0, concurrency: 2, queued: 0, connections: 2 },
      events: [
        { t: 10, type: 'arrival', id: 'c' },
        { t: 20, type: 'arrival', id: 'd' },
        { t: 30, type: 'close', connectionId: 'seed-cx-1', reason: 'upstream-rst' },
        { t: 40, type: 'close', connectionId: 'seed-cx-2', reason: 'upstream-rst' },
      ],
    });

    assert.ok(report.invariantPass);
    assert.equal(report.peaks.connections, 2, '连接数永不超过 maxConnections');

    assert.equal(ledgerEntry(report, 'c', 'queue', 10).blockedBy, 'maxConnections');
    assert.equal(ledgerEntry(report, 'd', 'queue', 20).blockedBy, 'maxConnections');

    const admitC = ledgerEntry(report, 'c', 'admit', 30);
    assert.ok(admitC, 'seed-cx-1 关闭释放连接槽后, c 准入');
    assert.equal(admitC.connectionId, 'cx-001', '连接池重建了新连接');

    const admitD = ledgerEntry(report, 'd', 'admit', 40);
    assert.ok(admitD, 'seed-cx-2 关闭后 d 准入并再次重建连接');
    assert.equal(admitD.connectionId, 'cx-002');

    const rebuilds = report.actions.filter(
      (action) => action.action === 'connection_created' && action.reason === 'pool-rebuild-after-close',
    );
    assert.equal(rebuilds.length, 2);
    assert.equal(report.stats.connectionClosed, 2);
    assert.equal(report.stats.connectionCreated, 4, '2 个初始连接 + 2 个重建连接');
  });

  it('HTTP/2 风格多流连接: 流容量满后排队, 释放一个流即复用', () => {
    const report = runSimulation({
      name: 'multiplex-stream-boundary',
      horizonMs: 200,
      limits: { maxConnections: 1, maxPending: 5, maxRequests: 4, maxRetries: 2, streamsPerConnection: 2 },
      circuit: circuitOff,
      initial: { time: 0, concurrency: 2, queued: 0, connections: 1 },
      events: [
        { t: 10, type: 'arrival', id: 'c' },
        { t: 20, type: 'response', requestId: 'seed-active-1', status: 200 },
      ],
    });

    assert.ok(report.invariantPass);
    const queueC = ledgerEntry(report, 'c', 'queue', 10);
    assert.ok(queueC, '唯一连接的 2 个流都被占用, c 排队');
    assert.equal(queueC.blockedBy, 'maxConnections');

    const admitC = ledgerEntry(report, 'c', 'admit', 20);
    assert.ok(admitC, '一个流释放后 c 复用同一连接');
    assert.equal(admitC.connectionId, 'seed-cx-1');
    assert.equal(report.peaks.connections, 1);
    assert.equal(report.peaks.active, 2);
  });

  it('初始积压在 t=0 的 initial-drain 中按剩余槽位准入', () => {
    const report = runSimulation({
      name: 'initial-drain',
      horizonMs: 100,
      limits: { maxConnections: 4, maxPending: 10, maxRequests: 4, maxRetries: 2 },
      circuit: circuitOff,
      initial: { time: 0, concurrency: 2, queued: 3, connections: 2 },
      events: [],
    });

    const initialAdmits = report.ledger.filter(
      (entry) => entry.type === 'admit' && entry.t === 0 && entry.source === 'initial' && entry.id.startsWith('seed-queue'),
    );
    assert.equal(initialAdmits.length, 2, '2 个空闲请求槽位让 2 个初始排队请求立即准入');
    assert.deepEqual(initialAdmits.map((entry) => entry.id), ['seed-queue-1', 'seed-queue-2']);
    assert.deepEqual(report.queueFinal, ['seed-queue-3']);
    assert.ok(report.invariantPass);
  });
});
