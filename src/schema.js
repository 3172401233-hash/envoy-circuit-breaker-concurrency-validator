import { DEFAULT_RETRY_ON } from './constants.js';

function fail(message) {
  throw new Error(`[scenario] ${message}`);
}

function positiveInteger(value, name, { allowZero = false } = {}) {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    fail(`${name} must be an integer, got ${String(value)}`);
  }
  if (value < 0 || (!allowZero && value === 0)) {
    fail(`${name} must be ${allowZero ? 'non-negative' : 'positive'}, got ${value}`);
  }
  return value;
}

function nonNegativeNumber(value, name, fallback) {
  if (value === undefined || value === null) {
    return fallback;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    fail(`${name} must be a non-negative number, got ${String(value)}`);
  }
  return value;
}

function booleanValue(value, fallback) {
  if (value === undefined || value === null) {
    return fallback;
  }
  if (typeof value !== 'boolean') {
    fail(`expected boolean, got ${String(value)}`);
  }
  return value;
}

const KNOWN_EVENT_TYPES = new Set([
  'arrival',
  'response',
  'close',
  'health',
  'timeout',
]);

export function normalizeScenario(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail('scenario must be a JSON object');
  }

  const rawLimits = input.limits ?? {};
  const limits = {
    maxConnections: positiveInteger(rawLimits.maxConnections ?? 1024, 'limits.maxConnections'),
    maxPending: positiveInteger(rawLimits.maxPending ?? 1024, 'limits.maxPending'),
    maxRequests: positiveInteger(rawLimits.maxRequests ?? 1024, 'limits.maxRequests'),
    maxRetries: positiveInteger(rawLimits.maxRetries ?? 3, 'limits.maxRetries'),
    streamsPerConnection: positiveInteger(rawLimits.streamsPerConnection ?? 1, 'limits.streamsPerConnection'),
  };

  const rawRetry = input.retry ?? {};
  const retry = {
    enabled: booleanValue(rawRetry.enabled, (rawRetry.maxAttempts ?? 1) >= 2),
    maxAttempts: positiveInteger(rawRetry.maxAttempts ?? 1, 'retry.maxAttempts', { allowZero: false }),
    backoffMs: nonNegativeNumber(rawRetry.backoffMs ?? 100, 'retry.backoffMs', 100),
    backoffFactor: nonNegativeNumber(rawRetry.backoffFactor ?? 2, 'retry.backoffFactor', 2) || 1,
    budgetPercent: positiveInteger(rawRetry.budgetPercent ?? 20, 'retry.budgetPercent'),
    minRetryConcurrency: positiveInteger(rawRetry.minRetryConcurrency ?? 3, 'retry.minRetryConcurrency', { allowZero: true }),
    enforceBudget: booleanValue(rawRetry.enforceBudget, true),
    retryPartial: booleanValue(rawRetry.retryPartial, false),
    retryOn: Array.isArray(rawRetry.retryOn) && rawRetry.retryOn.length > 0
      ? [...rawRetry.retryOn]
      : [...DEFAULT_RETRY_ON],
  };
  if (retry.budgetPercent > 100) {
    fail('retry.budgetPercent must be between 0 and 100');
  }

  const rawCircuit = input.circuit ?? {};
  const circuit = {
    enabled: booleanValue(rawCircuit.enabled, true),
    errorThreshold: positiveInteger(rawCircuit.errorThreshold ?? 5, 'circuit.errorThreshold'),
    windowMs: nonNegativeNumber(rawCircuit.windowMs ?? 10000, 'circuit.windowMs', 10000),
    errorRate: rawCircuit.errorRate === undefined || rawCircuit.errorRate === null
      ? null
      : (() => {
          const rate = Number(rawCircuit.errorRate);
          if (!Number.isFinite(rate) || rate <= 0 || rate > 1) {
            fail('circuit.errorRate must be in (0, 1]');
          }
          return rate;
        })(),
    minSamples: positiveInteger(rawCircuit.minSamples ?? 5, 'circuit.minSamples'),
    cooldownMs: nonNegativeNumber(rawCircuit.cooldownMs ?? 1000, 'circuit.cooldownMs', 1000),
    backoffFactor: nonNegativeNumber(rawCircuit.backoffFactor ?? 2, 'circuit.backoffFactor', 2) || 1,
    maxCooldownMs: nonNegativeNumber(rawCircuit.maxCooldownMs ?? 30000, 'circuit.maxCooldownMs', 30000),
    halfOpenProbes: positiveInteger(rawCircuit.halfOpenProbes ?? 1, 'circuit.halfOpenProbes'),
    probeTimeoutMs: nonNegativeNumber(rawCircuit.probeTimeoutMs ?? 0, 'circuit.probeTimeoutMs', 0),
    tripOnHealth: booleanValue(rawCircuit.tripOnHealth, true),
  };
  if (circuit.maxCooldownMs < circuit.cooldownMs) {
    fail('circuit.maxCooldownMs must be >= circuit.cooldownMs');
  }

  const rawInitial = input.initial ?? {};
  const initial = {
    time: nonNegativeNumber(rawInitial.time ?? 0, 'initial.time', 0),
    concurrency: positiveInteger(rawInitial.concurrency ?? rawInitial.currentConcurrency ?? 0, 'initial.concurrency', { allowZero: true }),
    queued: positiveInteger(rawInitial.queued ?? rawInitial.queue ?? 0, 'initial.queued', { allowZero: true }),
    retries: positiveInteger(rawInitial.retries ?? 0, 'initial.retries', { allowZero: true }),
    connections: positiveInteger(rawInitial.connections ?? 0, 'initial.connections', { allowZero: true }),
  };
  if (initial.concurrency > limits.maxRequests) {
    fail(`initial.concurrency (${initial.concurrency}) exceeds limits.maxRequests (${limits.maxRequests})`);
  }
  if (initial.queued > limits.maxPending) {
    fail(`initial.queued (${initial.queued}) exceeds limits.maxPending (${limits.maxPending})`);
  }
  if (initial.retries > limits.maxRetries) {
    fail(`initial.retries (${initial.retries}) exceeds limits.maxRetries (${limits.maxRetries})`);
  }
  if (initial.retries > initial.concurrency) {
    fail('initial.retries cannot exceed initial.concurrency');
  }
  if (initial.connections > limits.maxConnections) {
    fail(`initial.connections (${initial.connections}) exceeds limits.maxConnections (${limits.maxConnections})`);
  }
  const minConnectionsForConcurrency = Math.ceil(initial.concurrency / limits.streamsPerConnection);
  if (initial.connections > 0 && initial.connections < minConnectionsForConcurrency) {
    fail(`initial.connections (${initial.connections}) cannot carry initial.concurrency (${initial.concurrency}) with streamsPerConnection=${limits.streamsPerConnection}; need at least ${minConnectionsForConcurrency}`);
  }

  const healthEvents = Array.isArray(input.health)
    ? input.health.map((entry, index) => {
        if (!entry || typeof entry !== 'object') {
          fail(`health[${index}] must be an object`);
        }
        if (typeof entry.healthy !== 'boolean') {
          fail(`health[${index}].healthy must be a boolean`);
        }
        return { type: 'health', t: nonNegativeNumber(entry.t, `health[${index}].t`, 0), healthy: entry.healthy, note: entry.note ?? null };
      })
    : [];

  const rawEvents = Array.isArray(input.events) ? input.events : [];
  const events = [...healthEvents, ...rawEvents].map((event, index) => {
    if (!event || typeof event !== 'object') {
      fail(`events[${index}] must be an object`);
    }
    const type = event.type;
    if (!KNOWN_EVENT_TYPES.has(type)) {
      fail(`events[${index}].type must be one of ${[...KNOWN_EVENT_TYPES].join(', ')}, got ${String(type)}`);
    }
    const t = nonNegativeNumber(event.t, `events[${index}].t`, 0);
    const normalized = { ...event, t };
    if (type === 'response' && event.requestId === undefined) {
      fail(`events[${index}] response requires requestId`);
    }
    if (type === 'close' && event.connectionId === undefined) {
      fail(`events[${index}] close requires connectionId`);
    }
    if (type === 'timeout' && event.requestId === undefined) {
      fail(`events[${index}] timeout requires requestId`);
    }
    return normalized;
  });

  let script = null;
  if (input.script !== undefined && input.script !== null) {
    const phases = Array.isArray(input.script.phases) ? input.script.phases : [];
    if (phases.length === 0) {
      fail('script.phases must be a non-empty array');
    }
    script = {
      phases: phases.map((phase, index) => {
        if (!phase || typeof phase !== 'object') {
          fail(`script.phases[${index}] must be an object`);
        }
        const outcome = phase.outcome ?? 'ok';
        if (!['ok', 'error', 'partial', 'close', 'timeout'].includes(outcome)) {
          fail(`script.phases[${index}].outcome is invalid: ${String(outcome)}`);
        }
        return {
          t: nonNegativeNumber(phase.t ?? 0, `script.phases[${index}].t`, 0),
          healthy: typeof phase.healthy === 'boolean' ? phase.healthy : null,
          outcome,
          latencyMs: nonNegativeNumber(phase.latencyMs ?? 0, `script.phases[${index}].latencyMs`, 0),
          status: phase.status ?? (outcome === 'ok' ? 200 : 503),
          note: phase.note ?? null,
        };
      }).sort((a, b) => a.t - b.t),
    };
  }

  const horizonMs = input.horizonMs === undefined || input.horizonMs === null
    ? null
    : nonNegativeNumber(input.horizonMs, 'horizonMs', 0);
  if (horizonMs !== null && horizonMs < initial.time) {
    fail('horizonMs must be >= initial.time');
  }

  return {
    name: typeof input.name === 'string' ? input.name : 'unnamed-scenario',
    description: typeof input.description === 'string' ? input.description : '',
    horizonMs,
    timeoutMs: nonNegativeNumber(input.timeoutMs ?? 0, 'timeoutMs', 0),
    limits,
    retry,
    circuit,
    initial,
    events,
    script,
  };
}
