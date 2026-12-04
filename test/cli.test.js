import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = path.join(root, 'src', 'cli.js');
const examplePath = path.join(root, 'examples', 'herd-recovery.json');

function runCli(args) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

describe('CLI 端到端', () => {
  it('文本模式输出完整中文报告并以 0 退出', () => {
    const result = runCli([examplePath]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Envoy 风格并发熔断验证报告/);
    assert.match(result.stdout, /\[2\] 错误打开 \/ 关闭区间/);
    assert.match(result.stdout, /\[3\] 恢复动作时间线/);
    assert.match(result.stdout, /\[4\] 每次准入与释放流水/);
    assert.match(result.stdout, /\[5\] 计数、峰值与不变量/);
    assert.match(result.stdout, /不连接真实 Envoy/);
    assert.match(result.stdout, /PASS/);
  });

  it('--json 输出可解析的报告且标记离线', () => {
    const result = runCli([examplePath, '--json']);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.offline, true);
    assert.equal(report.name, 'upstream-recovery-thundering-herd');
    assert.equal(report.invariantPass, true);
    assert.ok(Array.isArray(report.ledger));
    assert.ok(report.ledger.length > 100);
  });

  it('--demo 等价于运行内置示例', () => {
    const result = runCli(['--demo', '--json']);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.name, 'upstream-recovery-thundering-herd');
  });

  it('支持从 stdin 读取场景 (-, --json)', () => {
    const scenario = JSON.stringify({
      name: 'stdin-case',
      horizonMs: 50,
      limits: { maxConnections: 1, maxPending: 1, maxRequests: 1, maxRetries: 1 },
      circuit: { enabled: false },
      events: [{ t: 0, type: 'arrival', id: 'a1' }],
    });
    const result = spawnSync(process.execPath, [cliPath, '-', '--json'], {
      cwd: root,
      encoding: 'utf8',
      input: scenario,
      timeout: 30_000,
    });
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.name, 'stdin-case');
    assert.equal(report.stats.admitted, 1);
  });

  it('场景文件不存在时以非零退出并给出可读错误', () => {
    const result = runCli([path.join(root, 'examples', 'missing.json')]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /无法读取\/解析场景/);
  });

  it('非法场景内容以非零退出', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cb-validator-'));
    const invalid = path.join(dir, 'bad.json');
    writeFileSync(invalid, JSON.stringify({ limits: { maxRequests: 1 }, initial: { concurrency: 9 } }));
    const result = runCli([invalid]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /仿真失败|无法读取\/解析场景/);
  });

  it('--help 打印用法', () => {
    const result = runCli(['--help']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /node --test/);
    assert.match(result.stdout, /不连接真实代理/);
  });
});
