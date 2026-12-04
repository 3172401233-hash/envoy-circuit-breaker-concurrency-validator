function pad(value, width) {
  return String(value).padStart(width, ' ');
}

function fmtTime(value) {
  if (value === null || value === undefined) {
    return '  -  ';
  }
  return pad(Math.round(value), 6);
}

function shortId(id, max = 22) {
  const text = String(id);
  return text.length <= max ? text.padEnd(max) : `${text.slice(0, max - 1)}…`;
}

const STATE_LABEL = {
  closed: 'CLOSED',
  open: 'OPEN',
  half_open: 'HALF_OPEN',
};

const LEDGER_LABEL = {
  admit: 'ADMIT ',
  queue: 'QUEUE ',
  reject: 'REJECT',
  release: 'RELEASE',
  circuit: 'CIRCUIT',
};

export function renderTextReport(report) {
  const lines = [];
  const rule = '='.repeat(92);
  const thin = '-'.repeat(92);

  lines.push(rule);
  lines.push('Envoy 风格并发熔断验证报告 —— 离线确定性仿真（不连接真实 Envoy / 代理 / 上游）');
  lines.push(`场景: ${report.name}    时间范围: 0 ~ ${report.horizonMs} ms    目标 Node: ${report.nodeTarget}`);
  if (report.description) {
    lines.push(`说明: ${report.description}`);
  }
  lines.push(rule);

  lines.push('');
  lines.push('[1] 输入限额与初始状态');
  lines.push(thin);
  const limits = report.limits;
  lines.push(`  maxConnections        = ${limits.maxConnections}      (Envoy cluster max_connections)`);
  lines.push(`  maxPending            = ${limits.maxPending}      (Envoy max_pending_requests)`);
  lines.push(`  maxRequests           = ${limits.maxRequests}      (Envoy max_requests 并发在途)`);
  lines.push(`  maxRetries            = ${limits.maxRetries}      (Envoy max_active_retries)`);
  lines.push(`  streamsPerConnection  = ${limits.streamsPerConnection}      (每连接流容量, 1 = HTTP/1.1 串行)`);
  const initial = report.initial;
  lines.push(`  初始 @${initial.time}ms: 并发=${initial.concurrency} 队列=${initial.queued} 在途重试=${initial.retries} 连接=${initial.connections}`);
  const retry = report.retry;
  lines.push(`  重试: enabled=${retry.enabled} maxAttempts(含首次)=${retry.maxAttempts} backoff=${retry.backoffMs}ms factor=${retry.backoffFactor} budget=${retry.budgetPercent}% minConcurrency=${retry.minRetryConcurrency} retryPartial=${retry.retryPartial}`);
  const circuit = report.circuitConfig;
  lines.push(`  错误熔断: enabled=${circuit.enabled} threshold=${circuit.errorThreshold} window=${circuit.windowMs}ms cooldown=${circuit.cooldownMs}ms backoffFactor=${circuit.backoffFactor} maxCooldown=${circuit.maxCooldownMs}ms probes=${circuit.halfOpenProbes} probeTimeout=${circuit.probeTimeoutMs}ms`);

  lines.push('');
  lines.push('[2] 错误打开 / 关闭区间（状态机分段）');
  lines.push(thin);
  lines.push(`  ${pad('#', 3)}  ${'状态'.padEnd(10)} ${'开始ms'.padStart(8)} ${'结束ms'.padStart(8)} ${'时长ms'.padStart(9)}  原因`);
  report.circuitIntervals.forEach((interval, index) => {
    const end = interval.end ?? report.horizonMs;
    const duration = end - interval.start;
    const stateLabel = (STATE_LABEL[interval.state] ?? interval.state).padEnd(10);
    lines.push(
      `  ${pad(index + 1, 3)}  ${stateLabel} ${fmtTime(interval.start)} ${fmtTime(end)} ${pad(duration, 9)}  ${interval.reason}${interval.openEnded ? '  (未关闭)' : ''}`,
    );
  });
  const openCount = report.circuitIntervals.filter((item) => item.state === 'open').length;
  lines.push(`  >> OPEN 区间数: ${openCount}; 熔断打开 ${report.stats.circuitOpens} 次, 半开重试失败重开 ${report.stats.circuitReopens} 次, 探测成功关闭 ${report.stats.circuitCloses} 次`);

  lines.push('');
  lines.push('[3] 恢复动作时间线');
  lines.push(thin);
  const hiddenInitialCx = report.actions.filter((action) => action.action === 'connection_created' && action.reason === 'initial-state').length;
  const hiddenReleaseDrains = report.actions.filter((action) => action.action === 'queue_drain' && String(action.trigger).startsWith('release:')).length;
  const visibleActions = report.actions.filter((action) => {
    if (action.action === 'connection_created' && action.reason === 'initial-state') {
      return false;
    }
    if (action.action === 'queue_drain' && String(action.trigger).startsWith('release:')) {
      return false;
    }
    return true;
  });
  if (visibleActions.length === 0) {
    lines.push('  (无)');
  }
  for (const action of visibleActions) {
    let detail = '';
    switch (action.action) {
      case 'circuit_open':
        detail = `reason=${action.reason} cooldown=${action.cooldownMs}ms -> openUntil=${action.openUntil}ms level=${action.level}`;
        break;
      case 'half_open_start':
        detail = `cooldown 结束, 放行 ${action.probes} 个探测`;
        break;
      case 'half_open_probe':
        detail = `probe=${action.probeId} 已准入`;
        break;
      case 'probe_queued':
        detail = `probe=${action.probeId} 等待资源 blockedBy=${action.blockedBy}`;
        break;
      case 'circuit_closed':
        detail = `reason=${action.reason}`;
        break;
      case 'circuit_reopened':
        detail = `reason=${action.reason} cooldown=${action.cooldownMs}ms -> openUntil=${action.openUntil}ms level=${action.level}`;
        break;
      case 'recovery_drain':
        detail = `排队前=${action.queuedBefore} 本次恢复准入=${action.drainAdmitted} 排队后=${action.queueAfter} 并发=${action.activeAfter}/${limits.maxRequests} 连接=${action.connectionsAfter}/${limits.maxConnections} 重试=${action.activeRetriesAfter}/${limits.maxRetries}`;
        break;
      case 'queue_drain':
        detail = `trigger=${action.trigger} 准入=${action.admitted} 排队后=${action.queueAfter}`;
        break;
      case 'connection_created':
        detail = `connection=${action.connectionId} reason=${action.reason} 连接数=${action.connectionsAfter}/${limits.maxConnections}`;
        break;
      case 'connection_closed':
        detail = `connection=${action.connectionId} reason=${action.reason} 连接数=${action.connectionsAfter}/${limits.maxConnections}`;
        break;
      case 'health_change':
        detail = `endpoint healthy=${action.healthy}${action.note ? ` note=${action.note}` : ''}`;
        break;
      case 'retry_scheduled':
        detail = `${action.requestId} -> ${action.retryId} attempt=${action.attempt} delay=${action.delayMs}ms due=${action.at}ms outcome=${action.outcome}`;
        break;
      case 'retry_skipped_partial':
        detail = `${action.requestId} 部分响应已开始, 默认不重试 (retryPartial=false)`;
        break;
      case 'retry_exhausted':
        detail = `${action.requestId} 已达 maxAttempts=${report.retry.maxAttempts}, 不再重试`;
        break;
      case 'rejected':
        detail = `request=${action.requestId} code=${action.code}${action.blockedBy ? ` blockedBy=${action.blockedBy}` : ''}`;
        break;
      default:
        detail = JSON.stringify(action);
    }
    lines.push(`  t=${fmtTime(action.t)}  ${action.action.padEnd(22)} ${detail}`);
  }
  const hiddenNotes = [];
  if (hiddenInitialCx > 0) hiddenNotes.push(`省略 ${hiddenInitialCx} 条 initial-state 建连动作(见[1]初始连接与[4]流水)`);
  if (hiddenReleaseDrains > 0) hiddenNotes.push(`省略 ${hiddenReleaseDrains} 条 release 触发的单条队列排空动作(每次释放后的准入见[4] ADMIT 行)`);
  for (const note of hiddenNotes) {
    lines.push(`  (折叠) ${note}`);
  }

  lines.push('');
  lines.push('[4] 每次准入与释放流水');
  lines.push(thin);
  lines.push(`  ${'t(ms)'.padStart(7)}  ${"事件".padEnd(8)} ${'请求'.padEnd(24)} ${'类型'.padEnd(9)} ${'结果/原因'.padEnd(26)} ${'活/限'.padStart(9)} ${'队列'.padStart(5)} ${'连接'.padStart(7)} ${'重试'.padStart(5)}`);
  for (const entry of report.ledger) {
    const label = LEDGER_LABEL[entry.type] ?? entry.type.toUpperCase();
    const kind = entry.kind ?? '-';
    let result = '';
    if (entry.type === 'admit') {
      result = `ADMIT${entry.source ? `[${entry.source}]` : ''}${entry.waitMs != null && entry.waitMs > 0 ? ` wait=${entry.waitMs}ms` : ''}${entry.budgetCap != null ? ` budgetCap=${entry.budgetCap}` : ''} cx=${entry.connectionId}`;
    } else if (entry.type === 'queue') {
      result = `QUEUE blockedBy=${entry.blockedBy ?? '-'}${entry.budgetCap != null ? ` budgetCap=${entry.budgetCap}` : ''}`;
    } else if (entry.type === 'reject') {
      result = `REJECT ${entry.code}${entry.blockedBy ? `/${entry.blockedBy}` : ''}`;
    } else if (entry.type === 'release') {
      result = `RELEASE ${entry.outcome}${entry.status != null ? ` status=${entry.status}` : ''} dur=${entry.durationMs}ms`;
    } else if (entry.type === 'circuit') {
      result = `${entry.from} -> ${entry.to} ${entry.reason}${entry.cooldownMs ? ` cooldown=${entry.cooldownMs}ms` : ''}`;
    }
    const activeCell = entry.activeAfter != null ? `${entry.activeAfter}/${limits.maxRequests}` : '-';
    const queueCell = entry.queueAfter != null ? String(entry.queueAfter) : '-';
    const connCell = entry.connectionsAfter != null ? `${entry.connectionsAfter}/${limits.maxConnections}` : '-';
    const retryCell = entry.activeRetriesAfter != null ? `${entry.activeRetriesAfter}/${limits.maxRetries}` : '-';
    lines.push(
      `  ${fmtTime(entry.t)}  ${label.padEnd(8)} ${shortId(entry.id ?? '-')} ${kind.padEnd(9)} ${shortId(result, 46).padEnd(46)} ${pad(activeCell, 9)} ${pad(queueCell, 5)} ${pad(connCell, 7)} ${pad(retryCell, 5)}`,
    );
  }

  lines.push('');
  lines.push('[5] 计数、峰值与不变量');
  lines.push(thin);
  const stats = report.stats;
  lines.push(`  到达 arrivals=${stats.arrivals}  准入 admitted=${stats.admitted}  入队 queued(累计)=${stats.queued}  拒绝 rejected=${stats.rejected}  释放 released=${stats.released}`);
  lines.push(`  重试: 调度=${stats.retriesScheduled} 准入=${stats.retriesAdmitted}  连接: 创建=${stats.connectionCreated} 关闭=${stats.connectionClosed}`);
  lines.push(`  overflow: pending_open=${stats.overflow.pending}  rq_active=${stats.overflow.maxRequests}  cx=${stats.overflow.maxConnections}  retry=${stats.overflow.maxRetries}  budget=${stats.overflow.retryBudget}  circuit_open=${stats.overflow.circuitOpen}  circuit_half_open=${stats.overflow.circuitHalfOpen}`);
  lines.push(`  峰值: 并发 active=${report.peaks.active}/${limits.maxRequests}  队列=${report.peaks.queued}/${limits.maxPending}  连接=${report.peaks.connections}/${limits.maxConnections}  在途重试=${report.peaks.activeRetries}/${limits.maxRetries}  同一时刻最多准入=${report.peaks.sameTimeAdmits}`);
  for (const burst of report.recoveryBursts) {
    lines.push(`  恢复突发 @${burst.t}ms: 队列前=${burst.queuedBefore} 单次排空准入=${burst.drainAdmitted} 队列后=${burst.queueAfter} (并发 ${burst.activeAfter}/${limits.maxRequests})`);
  }
  for (const invariant of report.invariants) {
    lines.push(`  不变量 ${invariant.ok ? 'PASS' : 'FAIL'}: ${invariant.name} (observed=${invariant.observed}, limit=${invariant.limit})`);
  }
  lines.push(`  总体不变量校验: ${report.invariantPass ? 'PASS —— 所有资源上限在整个时间线上未被突破' : 'FAIL —— 存在上限突破，请检查场景/仿真'}`);

  lines.push('');
  lines.push('[6] 排队请求结局');
  lines.push(thin);
  const queuedRequests = report.requests.filter((request) => request.queuedAt !== null);
  if (queuedRequests.length === 0) {
    lines.push('  (没有请求进入过等待队列)');
  } else {
    const admittedQueue = queuedRequests.filter((request) => request.admittedAt !== null && request.queuedAt !== null && request.admittedAt !== request.createdAt);
    const stillQueued = report.queueFinal;
    lines.push(`  曾入队 ${queuedRequests.length} 个; 其中等待后获准入 ${admittedQueue.length} 个; 报告结束时仍在队列 ${stillQueued.length} 个`);
    const waits = admittedQueue.map((request) => request.waitMs).filter((value) => value != null);
    if (waits.length > 0) {
      lines.push(`  排队等待 ms: min=${Math.min(...waits)}  max=${Math.max(...waits)}  avg=${Math.round(waits.reduce((sum, value) => sum + value, 0) / waits.length)}`);
    }
    if (stillQueued.length > 0) {
      lines.push(`  仍排队: ${stillQueued.slice(0, 20).join(', ')}${stillQueued.length > 20 ? ` ... (+${stillQueued.length - 20})` : ''}`);
    }
  }

  lines.push('');
  lines.push(rule);
  lines.push('本报告由 src/simulator.js 基于输入 JSON 逐事件计算；不建立任何真实 socket/HTTP 连接，不访问 Envoy 或上游代理。');
  lines.push(rule);
  return lines.join('\n');
}
