import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import process from 'node:process';
import { runSimulation } from './simulator.js';
import { renderTextReport } from './render.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SCENARIO = path.join(__dirname, '..', 'examples', 'herd-recovery.json');

function printHelp() {
  console.log(`envoy-circuit-breaker-concurrency-validator

用法:
  node src/cli.js [scenario.json] [--json]
  node src/cli.js --demo [--json]
  cat scenario.json | node src/cli.js - [--json]
  npm start            # 运行 examples/herd-recovery.json 文本报告
  npm run demo:json    # 输出机器可读 JSON 报告
  npm test             # 运行 node --test 全部测试

参数:
  --json    输出完整 JSON 报告 (默认输出中文文本报告)
  --demo    使用内置示例 examples/herd-recovery.json
  -         从 stdin 读取场景 JSON
  -h, --help 显示本帮助

本工具是离线确定性仿真器: 不连接真实 Envoy、不连接真实代理或上游,
所有准入/释放/熔断区间均由场景输入与事件时间线计算得出。
`);
}

async function readScenario(spec) {
  if (spec === '-') {
    let raw = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) {
      raw += chunk;
    }
    return JSON.parse(raw);
  }
  const target = spec && spec !== '--demo' ? path.resolve(process.cwd(), spec) : DEFAULT_SCENARIO;
  const raw = await readFile(target, 'utf8');
  return JSON.parse(raw);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('-h') || args.includes('--help')) {
    printHelp();
    return;
  }

  const asJson = args.includes('--json');
  const positional = args.filter((arg) => !arg.startsWith('--'));
  const spec = positional[0] ?? (args.includes('--demo') ? '--demo' : DEFAULT_SCENARIO);

  let scenario;
  try {
    scenario = await readScenario(spec);
  } catch (error) {
    console.error(`无法读取/解析场景: ${error.message}`);
    process.exitCode = 1;
    return;
  }

  try {
    const report = runSimulation(scenario);
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(renderTextReport(report));
    }
    if (!report.invariantPass) {
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(`仿真失败: ${error.message}`);
    process.exitCode = 1;
  }
}

main();
