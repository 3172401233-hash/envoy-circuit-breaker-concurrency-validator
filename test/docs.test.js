import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readme = readFileSync(path.join(root, 'README.md'), 'utf8');

describe('README 文档约束', () => {
  it('声明 Node 24.16.0 与 node --test 运行方式', () => {
    assert.match(readme, /24\.16\.0/);
    assert.match(readme, /node --test/);
  });

  it('明确说明不连接真实代理/Envoy', () => {
    assert.match(readme, /不连接真实/);
    assert.match(readme, /离线/);
  });

  it('覆盖输入字段与三类测试场景说明', () => {
    for (const keyword of ['maxConnections', 'maxPending', 'maxRequests', 'maxRetries', '重试预算', '延迟恢复', '并发边界', '重试竞争']) {
      assert.ok(readme.includes(keyword), `README 缺少关键字: ${keyword}`);
    }
  });
});
