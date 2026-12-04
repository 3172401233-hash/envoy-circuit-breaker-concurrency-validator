# envoy-circuit-breaker-concurrency-validator

用 Node.js 24.16.0 对 Envoy 风格的并发熔断做**离线确定性验证**：输入 `max connections / max pending / max requests / max retries`、当前并发、队列、重试、端点健康和事件时间线，逐事件计算每一次准入（admit）、排队（queue）、拒绝（reject）与释放（release），输出错误熔断的打开/关闭区间、排队请求结局和恢复动作，并量化上游恢复瞬间的请求放大。

> **重要边界：本项目不连接真实 Envoy、不连接真实代理、不发起任何真实网络请求。** 所有“上游响应 / 连接关闭 / 健康变化”都来自 JSON 场景输入或脚本相位，仿真器是单进程、确定性的离散事件模型，可在 CI 中重复运行。它用于验证熔断策略与容量边界，不能替代对真实 Envoy 集群的压测。

## 背景与要验证的问题

Envoy 集群熔断有四类独立资源上限（见 [Envoy circuit breaking 文档](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/circuit_breaking)）：

| Envoy 配置 | 含义 | 溢出计数 |
| --- | --- | --- |
| `circuit_breakers.*.max_connections` | 到上游集群的最大连接数（含活跃/排空连接） | `upstream_cx_overflow` |
| `max_pending_requests` | 等待可用连接/流的最大排队请求数 | `upstream_rq_pending_overflow` |
| `max_requests` | 集群任一时刻在途请求上限 | `upstream_rq_active_overflow` |
| `max_retries` | 集群任一时刻在途重试上限 | `upstream_rq_retry_overflow` |

题目描述的放大链路：`max_requests` 打满后，新请求进入 pending 队列（受 `max_pending` 约束）；劣化期响应失败/连接关闭使连接池不断重建连接（受 `max_connections` 约束）；失败请求按退避产生重试（受 `max_retries` 与 retry budget 约束）；错误阈值触发熔断 OPEN，冷却后 HALF_OPEN 探测；**上游恢复、探测成功、熔断关闭的同一时刻，积压队列与重试一起被放行**，形成瞬时放大。本工具把这条链路变成可断言的时间线。

## 环境与运行

- Node.js `24.16.0`（`package.json` 声明 `engines.node >=24.16.0`，零第三方依赖）

```bash
node --version          # 期望 v24.16.0

npm test                # 等价于 node --test，运行全部测试
npm start               # 运行 examples/herd-recovery.json，输出中文文本报告
npm run demo:json       # 输出完整机器可读 JSON 报告

node src/cli.js examples/herd-recovery.json            # 文本报告
node src/cli.js examples/herd-recovery.json --json     # JSON 报告
cat scenario.json | node src/cli.js - --json           # 从 stdin 读取
node src/cli.js --demo                                 # 内置示例
node src/cli.js --help
```

CLI 退出码：`0` 成功且不变量全部 PASS；`1` 场景读取/解析/仿真失败；`2` 仿真完成但资源不变量被突破。

## 项目结构

```
package.json              # ESM、node --test 脚本、engines
src/constants.js          # 状态/结果/拒绝码/事件优先级常量
src/schema.js             # 场景输入归一化、默认值、边界校验
src/policy.js             # 重试预算公式、HTTP 结果归类等纯函数
src/simulator.js          # 离散事件引擎：准入管线、FIFO 队列、连接池、
                          # 熔断状态机、重试调度、区间/突发/不变量计算
src/render.js             # 中文文本报告渲染
src/cli.js                # 命令行入口（文件 / stdin / --demo / --json）
examples/herd-recovery.json  # 题目场景的完整复现（含脚本相位）
test/policy.test.js       # 预算公式、状态归类、schema 校验
test/simulator-boundary.test.js  # 并发边界：maxRequests/maxPending/maxConnections/多流
test/recovery.test.js     # 延迟恢复：阈值跳闸、探测成功/失败退避、端到端示例
test/retry-contention.test.js   # 重试竞争：maxRetries、budget、FIFO、部分响应、断连
test/cli.test.js          # CLI 子进程、stdin、错误退出码
test/docs.test.js         # README 约束检查
```

## 输入场景 Schema

顶层字段：

```jsonc
{
  "name": "my-scenario",
  "description": "可选说明",
  "horizonMs": 12000,          // 仿真截止时间；缺省则处理完所有事件
  "timeoutMs": 0,              // 普通请求准入后的硬超时(ms)，0=关闭

  "limits": {                  // 对应 Envoy 四类熔断 + 连接流容量
    "maxConnections": 40,
    "maxPending": 64,
    "maxRequests": 32,
    "maxRetries": 8,
    "streamsPerConnection": 1 // 每连接并发流：1=HTTP/1.1 串行；>1 模拟 HTTP/2 多路复用
  },

  "retry": {                   // 重试策略与预算（缺省=不重试）
    "enabled": true,
    "maxAttempts": 3,          // 含首次的总尝试次数（Envoy num_retries = maxAttempts-1）
    "backoffMs": 200,
    "backoffFactor": 2,        // 第 n 次重试延迟 = backoffMs * factor^(attempt-1)
    "budgetPercent": 20,       // Envoy retry_budget.budget_percent
    "minRetryConcurrency": 3,  // Envoy retry_budget.min_retry_concurrency
    "enforceBudget": true,
    "retryPartial": false,     // 部分响应(响应已开始)默认不重试，避免重复 body
    "retryOn": ["error_5xx", "timeout", "connection_closed", "partial_response", "connect_failure"]
  },

  "circuit": {                 // 错误驱动的集群熔断状态机（验证“错误打开/关闭区间”）
    "enabled": true,
    "tripOnHealth": false,     // 顶层 health:false 事件是否立即跳闸（默认 true）
    "errorThreshold": 5,       // 连续错误数阈值（Envoy outlier consecutive_5xx 风格）
    "windowMs": 30000,
    "errorRate": null,         // 可选错误率阈值 (0,1]，配合 minSamples
    "minSamples": 5,
    "cooldownMs": 2000,        // OPEN 基础冷却
    "backoffFactor": 2,        // 探测失败重开的冷却退避倍数
    "maxCooldownMs": 8000,
    "halfOpenProbes": 1,       // HALF_OPEN 放行的探测数
    "probeTimeoutMs": 1000     // 探测超时；0=不额外超时
  },

  "initial": {                 // 场景起点的当前状态（题目要求的“当前并发/队列/重试”）
    "time": 0,
    "concurrency": 32,          // 当前在途请求（≤ maxRequests）
    "queued": 48,               // 当前 pending 队列长度（≤ maxPending）
    "retries": 4,               // 其中在途重试数（≤ maxRetries 且 ≤ concurrency）
    "connections": 32           // 当前连接数（≤ maxConnections；需能承载并发/流容量）
  },

  "health": [                   // 端点健康时间线（也可写进 events）
    { "t": 0, "healthy": false, "note": "劣化开始" },
    { "t": 3200, "healthy": true, "note": "上游恢复" }
  ],

  "script": {                   // 可选：按时间相位自动为每个准入请求生成完成事件
    "phases": [
      { "t": 0, "outcome": "error", "latencyMs": 5000, "status": 503 },
      { "t": 3200, "outcome": "ok", "latencyMs": 12, "status": 200 }
    ]
    // outcome: ok | error | partial | close | timeout
  },

  "events": [                   // 显式事件时间线（测试主要使用这种方式）
    { "t": 100, "type": "arrival", "id": "req-1" },
    { "t": 200, "type": "response", "requestId": "req-1", "status": 503 },
    { "t": 300, "type": "response", "requestId": "req-2", "status": 200, "complete": false },
    { "t": 400, "type": "close", "connectionId": "cx-001", "reason": "upstream-rst" },
    { "t": 500, "type": "health", "healthy": true },
    { "t": 600, "type": "timeout", "requestId": "req-3" }
  ]
}
```

种子 id 约定：初始并发请求为 `seed-active-<n>`（前 `initial.retries` 个为 `seed-retry-<n>`），初始队列请求为 `seed-queue-<n>`，初始连接为 `seed-cx-<n>`；事件可直接引用这些 id 安排响应/关闭。

## 仿真语义（每次准入与释放如何计算）

1. **事件循环**：最小堆按 `(t, 事件优先级, 序号)` 处理；同刻顺序为 熔断定时器 → 响应/超时/关闭/脚本完成 → 健康 → 重试到期 → 新到达。
2. **准入管线**（新到达、重试到期、探测、队列排空共用 `_evaluate`）：
   - 熔断门：`OPEN` 下普通请求拒绝 `circuit_open`；`HALF_OPEN` 下仅探测可通过，其余拒绝 `circuit_half_open`；队列在 `OPEN` 期间保持积压、不排空。
   - 重试门：`activeRetries >= maxRetries` → `retry_open`；否则按 Envoy 公式 `budgetCap = max(minRetryConcurrency, floor((active + queued) * budgetPercent / 100))`，`activeRetries >= budgetCap` → `retry_budget`。
   - 资源门：需要 `active < maxRequests`，且存在有空流容量的连接或可新建连接（`connections < maxConnections`）。
   - 可立即派发 → `admit`（分配/复用连接，记录 `waitMs`、快照计数）；否则若 `queue.length < maxPending` → FIFO 入队（记录绑定约束 `maxRequests / maxConnections / streamCapacity`）；队列已满 → 拒绝 `pending_open`，同时累加对应绑定资源的 overflow 计数。
3. **释放**：完整响应按状态码归类（2xx/3xx 成功、4xx 客户端错误、408/504 超时、5xx 错误）；`complete:false` 为部分响应，释放请求并关闭其连接；`close` 事件关闭连接并释放该连接上所有在途流（多流时可一次释放多个）；超时事件同理。释放后递减请求/重试/流计数，触发熔断错误统计、重试调度和 FIFO 排空。
4. **熔断状态机**：`CLOSED` 下连续错误达 `errorThreshold`（或滑动窗口错误率达 `errorRate`+`minSamples`，或 `health:false` 且 `tripOnHealth`）→ `OPEN`，冷却 `cooldownMs * backoffFactor^level`（封顶 `maxCooldownMs`）；冷却到期 → `HALF_OPEN` 放行探测；探测成功（含 4xx 这类有完整响应的结果）→ `CLOSED` 并执行恢复排空，记录 `recoveryBurst`；探测失败/超时 → `OPEN` 且退避加倍。
5. **重试**：失败结果属于 `retryOn` 且未达 `maxAttempts` 时，按指数退避调度 `retry-due`；部分响应默认不重试；重试到期重新走完整准入管线（可能入队竞争槽位）；被熔断/预算/上限拒绝时父请求终结。

## 输出

文本报告（`src/render.js`）包含六段：输入限额与初始状态、**错误打开/关闭区间表**（状态/开始/结束/时长/原因）、**恢复动作时间线**（跳闸、半开、探测、重开、关闭、`recovery_drain` 突发计数、建连/关连、重试调度与跳过）、**每次准入与释放流水**（t、事件、请求 id、类型、结果、活动/限额、队列、连接、重试快照）、计数/峰值/不变量、排队请求结局（入队数、等待 min/max/avg、仍排队 id）。

`--json` 报告额外提供 `circuitIntervals`、`queueTrace`（每事件时刻的计数轨迹）、`ledger`、`actions`、`requests`（含每个请求的准入/释放时间与结果）、`recoveryBursts`、`invariants` 与 `invariantPass`，便于接入自己的断言或看板。

内置示例 `examples/herd-recovery.json` 的实测结果（Node v24.16.0，`node src/cli.js examples/herd-recovery.json --json`）：

- 熔断区间：`CLOSED [0,450)` → `OPEN [450,2450)`（连续 5 次错误，冷却 2000ms）→ `HALF_OPEN [2450,3450)`（探测超时 1000ms）→ `OPEN [3450,7450)`（退避 4000ms）→ `HALF_OPEN [7450,7462)`（探测 12ms 成功）→ `CLOSED [7462,12000]`。
- 恢复动作：`7462ms` 探测成功关闭熔断，队列前 64，单次排空准入 **32**（=`maxRequests`，同一时刻准入峰值 32），队列剩 32；随后每 12ms 一波各放行 32，`12000ms` 前队列清零。
- 边界命中：队列峰值 64/64、并发峰值 32/32、连接峰值 32/40、在途重试峰值 4/8；`pending_open=1`（`in-a-19` @393ms）、`circuit_open=36`（OPEN 期间到达与重试到期被快速拒绝）；连接创建 35（32 初始 + 3 次池重建）、关闭 3。
- 账务闭合：`admitted=released=103`，四项资源不变量全部 PASS。

这组数字说明：若没有 `maxRequests/maxPending/maxRetries` 与熔断半开门控，恢复时刻会有 64 个积压 + 数十个退避重试同时打向上游；模型中这些放大被逐层限制在限额内，且 OPEN 期间的新流量被快速失败，不会继续堆积。

## 测试覆盖

`npm test`（`node --test`）共 38 个用例，覆盖题目要求的三个重点：

- **并发边界**（`test/simulator-boundary.test.js`）：并发恰好等于 `maxRequests` 时排队与 FIFO 释放；队列达 `maxPending` 的 `pending_open` 拒绝及绑定约束；`maxConnections` 打满后关连→池重建→放行；`streamsPerConnection=2` 多路复用流边界；初始积压的 t=0 排空。
- **延迟恢复**（`test/recovery.test.js`）：连续错误跳闸与冷却区间；探测成功才关闭并在关闭时刻排空（等待时长断言）；探测失败指数退避重开（2000ms 区间）；健康事件跳闸；端到端运行 `examples/herd-recovery.json`，断言两段 OPEN 区间 `[450,2450]`/`[3450,7450]`、`7462ms` 突发 32、pending/circuit 拒绝、探测超时与成功、账务闭合。
- **重试竞争**（`test/retry-contention.test.js`）：`maxRetries` 硬上限优先拒绝；retry budget 按基数百分比限流（10 个背景并发 → 预算 1）；重试与新请求竞争槽位并 FIFO 准入、退避链第 3 次尝试；部分响应默认不重试且关连、`retryPartial:true` 可重试；响应前连接关闭触发重试并重建连接；关闭 budget 后仅受 `maxRetries` 约束。
- 另有 `test/policy.test.js`（预算公式/状态归类/schema 校验）、`test/cli.test.js`（子进程文本/JSON/`--demo`/stdin/错误退出码/help）与 `test/docs.test.js`（文档约束）。

## 与真实 Envoy 的差异

本项目是**策略验证器**而非 Envoy 替代品：不实现 worker 线程间最终一致计数、真实 TCP/TLS/HTTP2、LB 选择、outlier ejection 的主机摘除百分比、重试插件或流式转发；同刻事件顺序与延迟均由输入显式给定。它忠实复刻了四类资源熔断的计数语义、pending FIFO、连接重建、重试预算公式与熔断状态机的**可观测行为**，适合在写 Envoy 配置前用场景推演容量与恢复曲线。如需验证真实代理行为，请在测试环境部署 Envoy 并配合压测工具——本仓库不会、也不能代替这一步。
