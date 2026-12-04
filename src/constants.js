export const CIRCUIT_STATE = Object.freeze({
  CLOSED: 'closed',
  OPEN: 'open',
  HALF_OPEN: 'half_open',
});

export const ADMISSION = Object.freeze({
  ADMIT: 'admit',
  QUEUE: 'queue',
  REJECT: 'reject',
});

export const OUTCOME = Object.freeze({
  SUCCESS: 'success',
  CLIENT_ERROR: 'client_error',
  ERROR_5XX: 'error_5xx',
  TIMEOUT: 'timeout',
  CONNECTION_CLOSED: 'connection_closed',
  PARTIAL_RESPONSE: 'partial_response',
  CONNECT_FAILURE: 'connect_failure',
});

export const ERROR_OUTCOMES = new Set([
  OUTCOME.ERROR_5XX,
  OUTCOME.TIMEOUT,
  OUTCOME.CONNECTION_CLOSED,
  OUTCOME.PARTIAL_RESPONSE,
  OUTCOME.CONNECT_FAILURE,
]);

export const DEFAULT_RETRY_ON = Object.freeze([
  OUTCOME.ERROR_5XX,
  OUTCOME.TIMEOUT,
  OUTCOME.CONNECTION_CLOSED,
  OUTCOME.PARTIAL_RESPONSE,
  OUTCOME.CONNECT_FAILURE,
]);

export const REJECT_CODE = Object.freeze({
  CIRCUIT_OPEN: 'circuit_open',
  CIRCUIT_HALF_OPEN: 'circuit_half_open',
  RETRY_OPEN: 'retry_open',
  RETRY_BUDGET: 'retry_budget',
  PENDING_OVERFLOW: 'pending_open',
});

export const EVENT_PRIORITY = Object.freeze({
  'circuit-timer': 0,
  response: 10,
  timeout: 10,
  close: 10,
  'script-completion': 10,
  health: 20,
  'retry-due': 30,
  arrival: 40,
});

export const OVERFLOW_STAT = Object.freeze({
  pending_open: 'upstream_rq_pending_overflow',
  rq_active_overflow: 'upstream_rq_active_overflow',
  cx_overflow: 'upstream_cx_overflow',
  retry_overflow: 'upstream_rq_retry_overflow',
  circuit_open: 'circuit_breakers_open',
});
