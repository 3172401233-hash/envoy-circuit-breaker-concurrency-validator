export function retryBudgetCap({ activeRequests, queuedRequests, config }) {
  const active = Number.isFinite(activeRequests) ? activeRequests : 0;
  const queued = Number.isFinite(queuedRequests) ? queuedRequests : 0;
  const base = Math.max(0, active) + Math.max(0, queued);
  const percentCap = Math.floor((base * config.budgetPercent) / 100);
  return Math.max(config.minRetryConcurrency, percentCap);
}

export function retryBudgetAllows({ activeRetries, maxRetries, budgetCap }) {
  return activeRetries < maxRetries && activeRetries < budgetCap;
}

export function classifyHttpStatus(status, complete = true) {
  if (complete === false) {
    return 'partial_response';
  }
  const code = Number(status);
  if (code === 408 || code === 504) {
    return 'timeout';
  }
  if (code >= 500) {
    return 'error_5xx';
  }
  if (code >= 400) {
    return 'client_error';
  }
  return 'success';
}

export function describeConstraint({ active, maxRequests, connections, maxConnections, streamCapacityFree, queueLength, maxPending }) {
  if (active >= maxRequests) {
    return 'max_requests';
  }
  if (!streamCapacityFree && connections >= maxConnections) {
    return 'max_connections';
  }
  if (!streamCapacityFree) {
    return 'stream_capacity';
  }
  if (queueLength >= maxPending) {
    return 'max_pending';
  }
  return null;
}
