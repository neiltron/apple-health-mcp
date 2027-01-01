// Run a packed Node server outside the checkout, so a missing platform
// binding can't be masked by the development install.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'apple-health-smoke-'));
try {
  writeFileSync(join(dir, 'HKQuantityTypeIdentifierStepCount.csv'),
    'sep=,\r\nstartDate,unit,value\r\n2025-01-01 12:00:00 +0000,count,350\r\n');
  const query = `SELECT version() AS engine, value FROM query_table('HKQuantityTypeIdentifierStepCount')`;
  const messages = [
    { id: 1, method: 'initialize', params: {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' }
    } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/call', params: { name: 'health_query', arguments: { query } } }
  ];
  const run = spawnSync(process.execPath, process.argv.slice(2), {
    cwd: dir, env: { ...process.env, HEALTH_DATA_DIR: dir, MAX_MEMORY_MB: '512' },
    input: messages.map(message => JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n').join(''),
    encoding: 'utf8', timeout: 60_000
  });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  const replies = run.stdout.trimEnd().split('\n').map(line => JSON.parse(line));
  assert.equal(replies.length, 2);
  assert.equal(replies.find(r => r.id === 1).result.serverInfo.name, 'apple-health-mcp');
  const response = replies.find(r => r.id === 2);
  assert.equal(response.error, undefined);
  assert.deepEqual(JSON.parse(response.result.content[0].text).rows, [['v2.0.1', 350]]);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
