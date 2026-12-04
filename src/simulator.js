import {
  CIRCUIT_STATE,
  EVENT_PRIORITY,
  OUTCOME,
  ERROR_OUTCOMES,
  REJECT_CODE,
} from './constants.js';
import { normalizeScenario } from './schema.js';
import { retryBudgetCap } from './policy.js';

const MAX_CIRCUIT_CYCLES = 100;

function compareEvents(a, b) {
  return a.t - b.t || a.priority - b.priority || a.seq - b.seq;
}

class MinHeap {
  constructor() {
    this.items = [];
  }

  get size() {
    return this.items.length;
  }

  push(event) {
    const items = this.items;
    items.push(event);
    let index = items.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (compareEvents(items[index], items[parent]) >= 0) {
        break;
      }
      [items[index], items[parent]] = [items[parent], items[index]];
      index = parent;
    }
  }

  pop() {
    const items = this.items;
    const top = items[0];
    const last = items.pop();
    if (items.length > 0) {
      items[0] = last;
      let index = 0;
      for (;;) {
        const left = index * 2 + 1;
        const right = left + 1;
        let smallest = index;
        if (left < items.length && compareEvents(items[left], items[smallest]) < 0) {
          smallest = left;
        }
        if (right < items.length && compareEvents(items[right], items[smallest]) < 0) {
          smallest = right;
        }
        if (smallest === index) {
          break;
        }
        [items[index], items[smallest]] = [items[smallest], items[index]];
        index = smallest;
      }
    }
    return top;
  }
}

export class Simulation {
  constructor(input) {
    this.scenario = normalizeScenario(input);
    const scenario = this.scenario;

    this.time = scenario.initial.time;
    this.heap = new MinHeap();
    this.seqCounter = 1_000_000;

    this.ledger = [];
    this.actions = [];
    this.segments = [];
    this.trace = [];
    this.requests = new Map();
    this.connections = new Map();
    this.closedConnections = [];
    this.queue = [];
    this.active = new Map();
    this.activeRetries = 0;
    this.cxSeq = 0;
    this.probeSeq = 0;
    this.circuitCycles = 0;

    this.outcomeWindow = [];
    this.consecutiveErrors = 0;
    this.endpointHealthy = true;

    this.stats = {
      arrivals: 0,
      admitted: 0,
      queued: 0,
      rejected: 0,
      released: 0,
      retriesScheduled: 0,
      retriesAdmitted: 0,
      connectionCreated: 0,
      connectionClosed: 0,
      circuitOpens: 0,
      circuitCloses: 0,
      circuitReopens: 0,
      overflow: {
        pending: 0,
        maxRequests: 0,
        maxConnections: 0,
        maxRetries: 0,
        retryBudget: 0,
        circuitOpen: 0,
        circuitHalfOpen: 0,
      },
    };

    this.peaks = {
      active: 0,
      queued: 0,
      connections: 0,
      activeRetries: 0,
      sameTimeAdmits: 0,
    };
    this.admitCountsAtTime = new Map();
    this.recoveryBursts = [];

    this.circuit = {
      state: CIRCUIT_STATE.CLOSED,
      since: this.time,
      reason: 'initial',
      level: 0,
      openUntil: null,
      cooldownMs: 0,
      probeId: null,
      probes: [],
    };
    this.currentSegment = {
      state: CIRCUIT_STATE.CLOSED,
      start: this.time,
      reason: 'initial',
    };

    this._seedInitialState();
    this._loadExternalEvents();
  }

  _nextSeq() {
    this.seqCounter += 1;
    return this.seqCounter;
  }

  _schedule(event) {
    this.heap.push({
      ...event,
      seq: event.seq ?? this._nextSeq(),
      priority: event.priority ?? EVENT_PRIORITY[event.type] ?? 50,
    });
  }

  _makeRequest({ id, kind = 'primary', parentId = null, attempt = 1, createdAt, seed = false }) {
    return {
      id,
      kind,
      parentId,
      attempt,
      createdAt,
      seed,
      queuedAt: null,
      admittedAt: null,
      releasedAt: null,
      connectionId: null,
      status: null,
      outcome: null,
      durationMs: null,
      waitMs: null,
      terminalReason: null,
    };
  }

  _createConnection(id, time, reason) {
    const connection = {
      id,
      state: 'ready',
      capacity: this.scenario.limits.streamsPerConnection,
      activeStreams: 0,
      createdAt: time,
      closeReason: null,
      closedAt: null,
    };
    this.connections.set(id, connection);
    this.stats.connectionCreated += 1;
    this.actions.push({
      t: time,
      action: 'connection_created',
      connectionId: id,
      reason,
      connectionsAfter: this.connections.size,
    });
    return connection;
  }

  _allocateConnection(time) {
    for (const connection of this.connections.values()) {
      if (connection.activeStreams < connection.capacity) {
        return connection;
      }
    }
    if (this.connections.size < this.scenario.limits.maxConnections) {
      this.cxSeq += 1;
      const id = `cx-${String(this.cxSeq).padStart(3, '0')}`;
      const reason = this.closedConnections.length > 0 ? 'pool-rebuild-after-close' : 'pool-create';
      return this._createConnection(id, time, reason);
    }
    return null;
  }

  _findCapacityConnection() {
    for (const connection of this.connections.values()) {
      if (connection.activeStreams < connection.capacity) {
        return connection;
      }
    }
    return null;
  }

  _recordLedger(entry) {
    this.ledger.push({ seq: this.ledger.length, ...entry });
  }

  _bumpPeaks() {
    this.peaks.active = Math.max(this.peaks.active, this.active.size);
    this.peaks.queued = Math.max(this.peaks.queued, this.queue.length);
    this.peaks.connections = Math.max(this.peaks.connections, this.connections.size);
    this.peaks.activeRetries = Math.max(this.peaks.activeRetries, this.activeRetries);
  }

  _seedInitialState() {
    const { initial, limits } = this.scenario;
    const time = initial.time;

    for (let index = 1; index <= initial.connections; index += 1) {
      this._createConnection(`seed-cx-${index}`, time, 'initial-state');
    }

    for (let index = 1; index <= initial.concurrency; index += 1) {
      const isRetry = index <= initial.retries;
      const id = isRetry ? `seed-retry-${index}` : `seed-active-${index - initial.retries}`;
      const request = this._makeRequest({
        id,
        kind: isRetry ? 'retry' : 'primary',
        attempt: isRetry ? 2 : 1,
        createdAt: time,
        seed: true,
      });
      this.requests.set(id, request);
      this.active.set(id, request);
      request.admittedAt = time;

      const connection = this._allocateConnection(time);
      if (!connection) {
        throw new Error(`[simulator] initial concurrency ${initial.concurrency} cannot be placed within maxConnections=${limits.maxConnections}`);
      }
      request.connectionId = connection.id;
      connection.activeStreams += 1;

      if (isRetry) {
        this.activeRetries += 1;
        this.stats.retriesAdmitted += 1;
      }
      this.stats.admitted += 1;
      this._recordLedger({
        t: time,
        type: 'admit',
        source: 'initial',
        id,
        kind: request.kind,
        attempt: request.attempt,
        connectionId: connection.id,
        waitMs: 0,
        activeAfter: this.active.size,
        queueAfter: this.queue.length,
        connectionsAfter: this.connections.size,
        activeRetriesAfter: this.activeRetries,
      });

      if (this.scenario.script) {
        this._scheduleScriptCompletion(request, time);
      }
    }

    for (let index = 1; index <= initial.queued; index += 1) {
      const id = `seed-queue-${index}`;
      const request = this._makeRequest({ id, kind: 'primary', attempt: 1, createdAt: time, seed: true });
      request.queuedAt = time;
      this.requests.set(id, request);
      this.queue.push(request);
      this.stats.queued += 1;
      this._recordLedger({
        t: time,
        type: 'queue',
        source: 'initial',
        id,
        kind: 'primary',
        attempt: 1,
        blockedBy: 'initial-backlog',
        activeAfter: this.active.size,
        queueAfter: this.queue.length,
        connectionsAfter: this.connections.size,
        activeRetriesAfter: this.activeRetries,
      });
    }

    this._bumpPeaks();
  }

  _loadExternalEvents() {
    this.scenario.events.forEach((event, index) => {
      this._schedule({ ...event, seq: index });
    });
  }

  _evaluate(request) {
    const { limits, retry: retryConfig } = this.scenario;

    if (request.kind !== 'probe' && !request.bypassCircuit) {
      if (this.circuit.state === CIRCUIT_STATE.OPEN) {
        return { decision: 'reject', code: REJECT_CODE.CIRCUIT_OPEN };
      }
      if (this.circuit.state === CIRCUIT_STATE.HALF_OPEN) {
        return { decision: 'reject', code: REJECT_CODE.CIRCUIT_HALF_OPEN };
      }
    }

    if (request.kind === 'retry') {
      const budgetCap = retryBudgetCap({
        activeRequests: this.active.size,
        queuedRequests: this.queue.length,
        config: retryConfig,
      });
      request.budgetCapAtCheck = budgetCap;
      if (this.activeRetries >= limits.maxRetries) {
        return { decision: 'reject', code: REJECT_CODE.RETRY_OPEN, blockedBy: 'maxRetries', budgetCap };
      }
      if (retryConfig.enforceBudget && this.activeRetries >= budgetCap) {
        return { decision: 'reject', code: REJECT_CODE.RETRY_BUDGET, blockedBy: 'retryBudget', budgetCap };
      }
    }

    const hasRequestSlot = this.active.size < limits.maxRequests;
    const capacityConnection = this._findCapacityConnection();
    const canCreateConnection = this.connections.size < limits.maxConnections;

    if (hasRequestSlot && (capacityConnection || canCreateConnection)) {
      return {
        decision: 'admit',
        connection: capacityConnection,
        createConnection: !capacityConnection && canCreateConnection,
      };
    }

    const blockedBy = !hasRequestSlot
      ? 'maxRequests'
      : !canCreateConnection
        ? 'maxConnections'
        : 'streamCapacity';

    if (this.queue.length < limits.maxPending) {
      return { decision: 'queue', blockedBy };
    }
    return { decision: 'reject', code: REJECT_CODE.PENDING_OVERFLOW, blockedBy };
  }

  _applyAdmit(request, time, evaluation) {
    let connection = evaluation.connection ?? null;
    if (!connection) {
      connection = this._allocateConnection(time);
    }
    if (!connection) {
      this.queue.push(request);
      request.queuedAt = request.queuedAt ?? time;
      this.stats.queued += 1;
      this._recordLedger({
        t: time,
        type: 'queue',
        id: request.id,
        kind: request.kind,
        attempt: request.attempt,
        blockedBy: 'connection-allocation-failed',
        activeAfter: this.active.size,
        queueAfter: this.queue.length,
        connectionsAfter: this.connections.size,
        activeRetriesAfter: this.activeRetries,
      });
      return;
    }

    request.admittedAt = time;
    request.connectionId = connection.id;
    if (request.queuedAt !== null) {
      request.waitMs = time - request.queuedAt;
    }
    connection.activeStreams += 1;
    this.active.set(request.id, request);
    this.stats.admitted += 1;

    if (request.kind === 'retry') {
      this.activeRetries += 1;
      this.stats.retriesAdmitted += 1;
    }
    if (request.kind === 'probe') {
      this.circuit.probeId = request.id;
    }

    const admitCount = (this.admitCountsAtTime.get(time) ?? 0) + 1;
    this.admitCountsAtTime.set(time, admitCount);
    this.peaks.sameTimeAdmits = Math.max(this.peaks.sameTimeAdmits, admitCount);
    this._bumpPeaks();

    this._recordLedger({
      t: time,
      type: 'admit',
      source: request.seed ? 'initial' : request.parentId ? 'retry' : request.kind === 'probe' ? 'probe' : 'arrival',
      id: request.id,
      kind: request.kind,
      attempt: request.attempt,
      connectionId: connection.id,
      waitMs: request.waitMs,
      budgetCap: request.budgetCapAtCheck ?? null,
      activeAfter: this.active.size,
      queueAfter: this.queue.length,
      connectionsAfter: this.connections.size,
      activeRetriesAfter: this.activeRetries,
    });

    if (this.scenario.script) {
      this._scheduleScriptCompletion(request, time);
    }

    if (request.kind === 'probe' && this.scenario.circuit.probeTimeoutMs > 0) {
      this._schedule({
        type: 'timeout',
        t: time + this.scenario.circuit.probeTimeoutMs,
        requestId: request.id,
      });
    } else if (this.scenario.timeoutMs > 0) {
      this._schedule({
        type: 'timeout',
        t: time + this.scenario.timeoutMs,
        requestId: request.id,
      });
    }
  }

  _applyReject(request, time, evaluation) {
    this.stats.rejected += 1;
    const code = evaluation.code;
    if (code === REJECT_CODE.PENDING_OVERFLOW) {
      this.stats.overflow.pending += 1;
      if (evaluation.blockedBy === 'maxRequests') {
        this.stats.overflow.maxRequests += 1;
      } else if (evaluation.blockedBy === 'maxConnections') {
        this.stats.overflow.maxConnections += 1;
      }
    } else if (code === REJECT_CODE.RETRY_OPEN) {
      this.stats.overflow.maxRetries += 1;
    } else if (code === REJECT_CODE.RETRY_BUDGET) {
      this.stats.overflow.retryBudget += 1;
    } else if (code === REJECT_CODE.CIRCUIT_OPEN) {
      this.stats.overflow.circuitOpen += 1;
    } else if (code === REJECT_CODE.CIRCUIT_HALF_OPEN) {
      this.stats.overflow.circuitHalfOpen += 1;
    }

    request.terminalReason = code;
    request.releasedAt = time;

    this._recordLedger({
      t: time,
      type: 'reject',
      id: request.id,
      kind: request.kind,
      attempt: request.attempt,
      code,
      blockedBy: evaluation.blockedBy ?? null,
      budgetCap: evaluation.budgetCap ?? null,
      activeAfter: this.active.size,
      queueAfter: this.queue.length,
      connectionsAfter: this.connections.size,
      activeRetriesAfter: this.activeRetries,
    });

    this.actions.push({
      t: time,
      action: 'rejected',
      requestId: request.id,
      code,
      blockedBy: evaluation.blockedBy ?? null,
    });

    if (request.kind === 'retry' && request.parentId) {
      const parent = this.requests.get(request.parentId);
      if (parent && !parent.terminalReason) {
        parent.terminalReason = code;
        parent.releasedAt = time;
      }
    }
  }

  _ingest(request, time) {
    if (!this.requests.has(request.id)) {
      this.requests.set(request.id, request);
    }
    const evaluation = this._evaluate(request);
    if (evaluation.decision === 'admit') {
      this._applyAdmit(request, time, evaluation);
    } else if (evaluation.decision === 'queue') {
      request.queuedAt = time;
      this.queue.push(request);
      this.stats.queued += 1;
      this._recordLedger({
        t: time,
        type: 'queue',
        id: request.id,
        kind: request.kind,
        attempt: request.attempt,
        blockedBy: evaluation.blockedBy,
        budgetCap: evaluation.budgetCap ?? null,
        activeAfter: this.active.size,
        queueAfter: this.queue.length,
        connectionsAfter: this.connections.size,
        activeRetriesAfter: this.activeRetries,
      });
      this._bumpPeaks();
    } else {
      this._applyReject(request, time, evaluation);
    }
  }

  _pumpQueue(time, trigger) {
    if (this.circuit.state === CIRCUIT_STATE.OPEN) {
      return 0;
    }

    let admitted = 0;
    while (this.queue.length > 0) {
      const head = this.queue[0];
      if (this.circuit.state === CIRCUIT_STATE.HALF_OPEN && head.kind !== 'probe') {
        break;
      }
      const evaluation = this._evaluate(head);
      if (evaluation.decision === 'admit') {
        this.queue.shift();
        this._applyAdmit(head, time, evaluation);
        admitted += 1;
      } else if (evaluation.decision === 'reject') {
        this.queue.shift();
        this._applyReject(head, time, evaluation);
      } else {
        break;
      }
    }

    if (admitted > 0) {
      this.actions.push({
        t: time,
        action: 'queue_drain',
        trigger,
        admitted,
        queueAfter: this.queue.length,
      });
    }
    return admitted;
  }

  _phaseAt(time) {
    const phases = this.scenario.script.phases;
    let current = phases[0];
    for (const phase of phases) {
      if (phase.t <= time) {
        current = phase;
      } else {
        break;
      }
    }
    return current;
  }

  _scheduleScriptCompletion(request, time) {
    const phase = this._phaseAt(time);
    this._schedule({
      type: 'script-completion',
      t: time + phase.latencyMs,
      requestId: request.id,
      outcome: phase.outcome,
      status: phase.status,
    });
  }

  _transitionSegment(time, toState, reason) {
    this.segments.push({
      state: this.currentSegment.state,
      start: this.currentSegment.start,
      end: time,
      reason: this.currentSegment.reason,
    });
    this.currentSegment = { state: toState, start: time, reason };
  }

  _tripCircuit(time, reason) {
    if (this.scenario.circuit.enabled === false) {
      return;
    }
    if (this.circuit.state === CIRCUIT_STATE.OPEN) {
      return;
    }
    const config = this.scenario.circuit;
    const cooldownMs = Math.min(
      config.maxCooldownMs,
      config.cooldownMs * Math.pow(config.backoffFactor, this.circuit.level),
    );

    this._transitionSegment(time, CIRCUIT_STATE.OPEN, reason);
    this.circuit.state = CIRCUIT_STATE.OPEN;
    this.circuit.since = time;
    this.circuit.reason = reason;
    this.circuit.cooldownMs = cooldownMs;
    this.circuit.openUntil = time + cooldownMs;
    this.circuit.probeId = null;
    this.circuit.probes = [];
    this.circuitCycles += 1;
    this.stats.circuitOpens += 1;

    this._schedule({ type: 'circuit-timer', t: time + cooldownMs });
    this.actions.push({
      t: time,
      action: 'circuit_open',
      reason,
      cooldownMs,
      openUntil: time + cooldownMs,
      level: this.circuit.level,
    });
    this._recordLedger({
      t: time,
      type: 'circuit',
      from: CIRCUIT_STATE.CLOSED,
      to: CIRCUIT_STATE.OPEN,
      reason,
      cooldownMs,
    });
  }

  _startHalfOpen(time) {
    this._transitionSegment(time, CIRCUIT_STATE.HALF_OPEN, 'cooldown_elapsed');
    this.circuit.state = CIRCUIT_STATE.HALF_OPEN;
    this.circuit.since = time;
    this.circuit.reason = 'cooldown_elapsed';
    this.circuit.openUntil = null;
    this.circuit.probeId = null;
    this.circuit.probes = [];
    this.actions.push({ t: time, action: 'half_open_start', probes: this.scenario.circuit.halfOpenProbes });
    this._recordLedger({ t: time, type: 'circuit', from: CIRCUIT_STATE.OPEN, to: CIRCUIT_STATE.HALF_OPEN, reason: 'cooldown_elapsed' });

    for (let index = 0; index < this.scenario.circuit.halfOpenProbes; index += 1) {
      this._startProbe(time);
    }
  }

  _startProbe(time) {
    if (this.circuit.probes.length >= this.scenario.circuit.halfOpenProbes) {
      return;
    }
    this.probeSeq += 1;
    const id = `probe-${this.probeSeq}`;
    this.circuit.probes.push(id);
    const request = this._makeRequest({ id, kind: 'probe', attempt: 1, createdAt: time });
    this.requests.set(id, request);
    const evaluation = this._evaluate({ ...request, bypassCircuit: true });
    if (evaluation.decision === 'admit') {
      this._applyAdmit(request, time, evaluation);
      this.actions.push({ t: time, action: 'half_open_probe', probeId: id });
    } else if (evaluation.decision === 'queue') {
      request.queuedAt = time;
      this.queue.unshift(request);
      this.stats.queued += 1;
      this.circuit.probeId = id;
      this._recordLedger({
        t: time,
        type: 'queue',
        id,
        kind: 'probe',
        attempt: 1,
        blockedBy: evaluation.blockedBy,
        activeAfter: this.active.size,
        queueAfter: this.queue.length,
        connectionsAfter: this.connections.size,
        activeRetriesAfter: this.activeRetries,
      });
      this.actions.push({ t: time, action: 'probe_queued', probeId: id, blockedBy: evaluation.blockedBy });
    } else {
      this._applyReject(request, time, evaluation);
    }
  }

  _closeCircuit(time, reason) {
    if (this.circuit.state !== CIRCUIT_STATE.HALF_OPEN) {
      return;
    }
    this._transitionSegment(time, CIRCUIT_STATE.CLOSED, reason);
    this.circuit.state = CIRCUIT_STATE.CLOSED;
    this.circuit.since = time;
    this.circuit.reason = reason;
    this.circuit.level = 0;
    this.circuit.probeId = null;
    this.circuit.probes = [];
    this.circuit.openUntil = null;
    this.stats.circuitCloses += 1;

    this.actions.push({ t: time, action: 'circuit_closed', reason });
    this._recordLedger({ t: time, type: 'circuit', from: CIRCUIT_STATE.HALF_OPEN, to: CIRCUIT_STATE.CLOSED, reason });

    const queuedBefore = this.queue.length;
    const activeBefore = this.active.size;
    const admitted = this._pumpQueue(time, 'circuit-recovery-drain');
    const burst = {
      t: time,
      reason,
      queuedBefore,
      activeBefore,
      drainAdmitted: admitted,
      queueAfter: this.queue.length,
      activeAfter: this.active.size,
      connectionsAfter: this.connections.size,
      activeRetriesAfter: this.activeRetries,
    };
    this.recoveryBursts.push(burst);
    this.actions.push({ t: time, action: 'recovery_drain', ...burst });
  }

  _reopenCircuit(time, reason) {
    if (this.circuit.state !== CIRCUIT_STATE.HALF_OPEN) {
      return;
    }
    const config = this.scenario.circuit;
    this.circuit.level += 1;
    const cooldownMs = Math.min(
      config.maxCooldownMs,
      config.cooldownMs * Math.pow(config.backoffFactor, this.circuit.level),
    );

    this._transitionSegment(time, CIRCUIT_STATE.OPEN, reason);
    this.circuit.state = CIRCUIT_STATE.OPEN;
    this.circuit.since = time;
    this.circuit.reason = reason;
    this.circuit.cooldownMs = cooldownMs;
    this.circuit.openUntil = time + cooldownMs;
    this.circuit.probeId = null;
    this.circuit.probes = [];
    this.stats.circuitReopens += 1;

    this._schedule({ type: 'circuit-timer', t: time + cooldownMs });
    this.actions.push({ t: time, action: 'circuit_reopened', reason, cooldownMs, openUntil: time + cooldownMs, level: this.circuit.level });
    this._recordLedger({ t: time, type: 'circuit', from: CIRCUIT_STATE.HALF_OPEN, to: CIRCUIT_STATE.OPEN, reason, cooldownMs });
  }

  _recordOutcomeWindow(time, isError) {
    const config = this.scenario.circuit;
    this.outcomeWindow.push({ t: time, ok: !isError });
    const cutoff = time - config.windowMs;
    while (this.outcomeWindow.length > 0 && this.outcomeWindow[0].t < cutoff) {
      this.outcomeWindow.shift();
    }
    this.consecutiveErrors = isError ? this.consecutiveErrors + 1 : 0;

    if (this.circuit.state !== CIRCUIT_STATE.CLOSED || !config.enabled) {
      return;
    }

    let reason = null;
    if (this.consecutiveErrors >= config.errorThreshold) {
      reason = `consecutive_errors:${this.consecutiveErrors}`;
    } else if (config.errorRate !== null && this.outcomeWindow.length >= config.minSamples) {
      const errors = this.outcomeWindow.filter((entry) => !entry.ok).length;
      const rate = errors / this.outcomeWindow.length;
      if (rate >= config.errorRate) {
        reason = `error_rate:${errors}/${this.outcomeWindow.length}`;
      }
    }
    if (reason) {
      this._tripCircuit(time, reason);
    }
  }

  _closeConnection(connectionId, time, reason) {
    const connection = this.connections.get(connectionId);
    if (!connection) {
      return;
    }
    this.connections.delete(connectionId);
    connection.state = 'closed';
    connection.closedAt = time;
    connection.closeReason = reason;
    this.closedConnections.push({ id: connectionId, closedAt: time, reason });
    this.stats.connectionClosed += 1;
    this.actions.push({
      t: time,
      action: 'connection_closed',
      connectionId,
      reason,
      connectionsAfter: this.connections.size,
    });

    const victims = [...this.active.values()].filter((request) => request.connectionId === connectionId);
    for (const victim of victims) {
      this._releaseRequest(victim.id, time, OUTCOME.CONNECTION_CLOSED, { closeReason: reason });
    }
  }

  _maybeScheduleRetry(request, time, outcome) {
    const retryConfig = this.scenario.retry;
    if (!retryConfig.enabled) {
      return;
    }
    if (!retryConfig.retryOn.includes(outcome)) {
      return;
    }
    if (outcome === OUTCOME.PARTIAL_RESPONSE && !retryConfig.retryPartial) {
      this.actions.push({ t: time, action: 'retry_skipped_partial', requestId: request.id });
      return;
    }
    if (request.attempt >= retryConfig.maxAttempts) {
      this.actions.push({ t: time, action: 'retry_exhausted', requestId: request.id, attempt: request.attempt });
      return;
    }

    const delayMs = retryConfig.backoffMs * Math.pow(retryConfig.backoffFactor, request.attempt - 1);
    const rootId = request.parentId ?? request.id;
    const retryId = `${rootId}#retry${request.attempt + 1}`;
    if (this.requests.has(retryId)) {
      return;
    }
    const retryRequest = this._makeRequest({
      id: retryId,
      kind: 'retry',
      parentId: rootId,
      attempt: request.attempt + 1,
      createdAt: time,
    });
    this.requests.set(retryId, retryRequest);
    this.stats.retriesScheduled += 1;
    this._schedule({ type: 'retry-due', t: time + delayMs, requestId: retryId });
    this.actions.push({
      t: time,
      action: 'retry_scheduled',
      requestId: request.id,
      retryId,
      attempt: retryRequest.attempt,
      delayMs,
      at: time + delayMs,
      outcome,
    });
  }

  _handleProbeOutcome(time, outcome, request) {
    if (outcome === OUTCOME.SUCCESS || outcome === OUTCOME.CLIENT_ERROR) {
      this._closeCircuit(time, `probe_success:${request.id}:${outcome}`);
    } else {
      this._reopenCircuit(time, `probe_failed:${outcome}`);
    }
  }

  _releaseRequest(requestId, time, outcome, details = {}) {
    const request = this.active.get(requestId);
    if (!request) {
      return null;
    }

    this.active.delete(requestId);
    if (request.kind === 'retry') {
      this.activeRetries = Math.max(0, this.activeRetries - 1);
    }
    const connection = this.connections.get(request.connectionId);
    if (connection) {
      connection.activeStreams = Math.max(0, connection.activeStreams - 1);
    }

    request.releasedAt = time;
    request.outcome = outcome;
    if (details.status !== undefined) {
      request.status = details.status;
    }
    request.durationMs = time - (request.admittedAt ?? time);
    this.stats.released += 1;

    this._recordLedger({
      t: time,
      type: 'release',
      id: request.id,
      kind: request.kind,
      attempt: request.attempt,
      outcome,
      status: request.status,
      durationMs: request.durationMs,
      connectionId: request.connectionId,
      activeAfter: this.active.size,
      queueAfter: this.queue.length,
      connectionsAfter: this.connections.size,
      activeRetriesAfter: this.activeRetries,
    });

    if (outcome === OUTCOME.PARTIAL_RESPONSE && request.connectionId) {
      this._closeConnection(request.connectionId, time, 'partial-response-truncated');
    }

    if (request.kind === 'probe') {
      this._handleProbeOutcome(time, outcome, request);
    } else {
      const isError = ERROR_OUTCOMES.has(outcome);
      this._recordOutcomeWindow(time, isError);
      this._maybeScheduleRetry(request, time, outcome);
    }

    this._pumpQueue(time, `release:${outcome}`);
    if (this.circuit.state === CIRCUIT_STATE.HALF_OPEN) {
      this._startProbe(time);
    }
    return request;
  }

  _snapshot(time, trigger) {
    this._bumpPeaks();
    this.trace.push({
      t: time,
      trigger,
      circuit: this.circuit.state,
      endpointHealthy: this.endpointHealthy,
      active: this.active.size,
      queued: this.queue.length,
      connections: this.connections.size,
      activeRetries: this.activeRetries,
    });
  }

  _handleEvent(event) {
    switch (event.type) {
      case 'arrival': {
        this.stats.arrivals += 1;
        const id = event.id ?? `arrival-${this.stats.arrivals}`;
        if (this.requests.has(id)) {
          throw new Error(`[simulator] duplicate request id: ${id}`);
        }
        const request = this._makeRequest({
          id,
          kind: event.kind === 'probe' ? 'probe' : 'primary',
          attempt: 1,
          createdAt: event.t,
        });
        this._ingest(request, event.t);
        break;
      }
      case 'response': {
        const complete = event.complete !== false;
        const outcome = classifyOutcome(event.status ?? 200, complete);
        this._releaseRequest(event.requestId, event.t, outcome, {
          status: event.status ?? 200,
          complete,
        });
        break;
      }
      case 'close': {
        this._closeConnection(event.connectionId, event.t, event.reason ?? 'explicit-close');
        break;
      }
      case 'health': {
        this.endpointHealthy = event.healthy;
        this.actions.push({ t: event.t, action: 'health_change', healthy: event.healthy, note: event.note ?? null });
        if (event.healthy === false && this.scenario.circuit.enabled && this.scenario.circuit.tripOnHealth) {
          if (this.circuit.state === CIRCUIT_STATE.CLOSED) {
            this._tripCircuit(event.t, 'endpoint_unhealthy');
          } else if (this.circuit.state === CIRCUIT_STATE.HALF_OPEN) {
            this._reopenCircuit(event.t, 'endpoint_unhealthy');
          }
        }
        break;
      }
      case 'timeout': {
        this._releaseRequest(event.requestId, event.t, OUTCOME.TIMEOUT, {});
        break;
      }
      case 'retry-due': {
        const request = this.requests.get(event.requestId);
        if (request) {
          this._ingest(request, event.t);
        }
        break;
      }
      case 'circuit-timer': {
        if (this.circuit.state === CIRCUIT_STATE.OPEN) {
          if (this.circuitCycles > MAX_CIRCUIT_CYCLES) {
            this.actions.push({ t: event.t, action: 'circuit_cycles_guard', cycles: this.circuitCycles });
            break;
          }
          this._startHalfOpen(event.t);
        }
        break;
      }
      case 'script-completion': {
        const request = this.active.get(event.requestId);
        if (!request) {
          break;
        }
        if (event.outcome === 'ok') {
          this._releaseRequest(event.requestId, event.t, OUTCOME.SUCCESS, { status: event.status ?? 200 });
        } else if (event.outcome === 'error') {
          this._releaseRequest(event.requestId, event.t, OUTCOME.ERROR_5XX, { status: event.status ?? 503 });
        } else if (event.outcome === 'partial') {
          this._releaseRequest(event.requestId, event.t, OUTCOME.PARTIAL_RESPONSE, {
            status: event.status ?? 200,
            complete: false,
          });
        } else if (event.outcome === 'timeout') {
          this._releaseRequest(event.requestId, event.t, OUTCOME.TIMEOUT, {});
        } else if (event.outcome === 'close') {
          this._closeConnection(request.connectionId, event.t, 'script-upstream-close');
        }
        break;
      }
      default:
        throw new Error(`[simulator] unhandled event type: ${event.type}`);
    }
  }

  run() {
    this._snapshot(this.time, 'initial-state');
    this._pumpQueue(this.time, 'initial-drain');
    this._snapshot(this.time, 'initial-drain');

    let processed = 0;
    while (this.heap.size > 0) {
      const event = this.heap.pop();
      if (this.scenario.horizonMs !== null && event.t > this.scenario.horizonMs) {
        break;
      }
      processed += 1;
      if (processed > 200_000) {
        throw new Error('[simulator] event limit exceeded; check for infinite retry/circuit loops');
      }
      this.time = event.t;
      this._handleEvent(event);
      this._snapshot(this.time, event.type);
    }

    const endTime = this.scenario.horizonMs ?? this.time;
    this.segments.push({
      state: this.currentSegment.state,
      start: this.currentSegment.start,
      end: endTime,
      reason: this.currentSegment.reason,
      openEnded: this.scenario.horizonMs === null && this.currentSegment.state !== CIRCUIT_STATE.CLOSED,
    });
    this._snapshot(endTime, 'final');
    return this._buildReport(endTime);
  }

  _buildReport(endTime) {
    const limits = this.scenario.limits;
    const invariants = [
      { name: 'active <= maxRequests', ok: this.peaks.active <= limits.maxRequests, observed: this.peaks.active, limit: limits.maxRequests },
      { name: 'queue <= maxPending', ok: this.peaks.queued <= limits.maxPending, observed: this.peaks.queued, limit: limits.maxPending },
      { name: 'connections <= maxConnections', ok: this.peaks.connections <= limits.maxConnections, observed: this.peaks.connections, limit: limits.maxConnections },
      { name: 'activeRetries <= maxRetries', ok: this.peaks.activeRetries <= limits.maxRetries, observed: this.peaks.activeRetries, limit: limits.maxRetries },
    ];

    return {
      name: this.scenario.name,
      description: this.scenario.description,
      horizonMs: endTime,
      nodeTarget: '24.16.0',
      offline: true,
      limits: { ...limits },
      retry: { ...this.scenario.retry },
      circuitConfig: { ...this.scenario.circuit },
      initial: { ...this.scenario.initial },
      stats: {
        ...this.stats,
        overflow: { ...this.stats.overflow },
      },
      peaks: { ...this.peaks },
      recoveryBursts: this.recoveryBursts,
      circuitIntervals: this.segments,
      queueTrace: this.trace,
      actions: this.actions,
      ledger: this.ledger,
      requests: [...this.requests.values()].map((request) => ({ ...request })),
      queueFinal: this.queue.map((request) => request.id),
      connectionsFinal: [...this.connections.values()].map((connection) => ({ ...connection })),
      closedConnections: [...this.closedConnections],
      invariants,
      invariantPass: invariants.every((entry) => entry.ok),
    };
  }
}

function classifyOutcome(status, complete) {
  if (complete === false) {
    return OUTCOME.PARTIAL_RESPONSE;
  }
  if (status === 408 || status === 504) {
    return OUTCOME.TIMEOUT;
  }
  if (status >= 500) {
    return OUTCOME.ERROR_5XX;
  }
  if (status >= 400) {
    return OUTCOME.CLIENT_ERROR;
  }
  return OUTCOME.SUCCESS;
}

export function runSimulation(scenarioInput) {
  const simulation = new Simulation(scenarioInput);
  return simulation.run();
}
