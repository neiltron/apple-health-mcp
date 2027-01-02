// Run the package bin via npx from a fresh cache outside the checkout, then
// reuse that cache. No install-script approvals or server arguments.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const [, , npx, tarball] = process.argv;
const args = [resolve(npx), '-y', `--package=${resolve(tarball)}`, 'apple-health-mcp'];
const root = realpathSync(mkdtempSync(join(tmpdir(), 'apple-health-smoke-')));
const cwd = join(root, 'client');
const data = join(root, 'data');
const steps = 'HKQuantityTypeIdentifierStepCount';

function launch(configured) {
  const env = {
    ...process.env, npm_config_cache: join(root, 'cache'), npm_config_userconfig: join(root, '.npmrc'),
    MAX_MEMORY_MB: '512'
  };
  if (configured) env.HEALTH_DATA_DIR = data;
  else delete env.HEALTH_DATA_DIR;
  const query = `SELECT version(), current_setting('allowed_directories') AS dirs,
    current_setting('temp_directory') AS temp, current_setting('max_temp_directory_size') AS capacity,
    current_setting('lock_configuration') AS locked, current_setting('enable_external_access') AS external_access
    ${configured ? `, value FROM query_table('${steps}')` : ''}`;
  const messages = [
    { id: 1, method: 'initialize', params: {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' }
    } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/call', params: { name: 'health_query', arguments: { query } } }
  ];
  const run = spawnSync(process.execPath, args, {
    cwd, env, encoding: 'utf8', timeout: 90_000, killSignal: 'SIGKILL',
    input: messages.map(message => JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n').join('')
  });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  const replies = run.stdout.trimEnd().split('\n').map(line => JSON.parse(line));
  assert.equal(replies.length, 2);
  assert.equal(replies.find(r => r.id === 1).result.serverInfo.name, 'apple-health-mcp');
  const response = replies.find(r => r.id === 2);
  assert.equal(response.error, undefined);
  const { rows } = JSON.parse(response.result.content[0].text);
  assert.equal(rows.length, 1);
  const [engine, dirs, ...rest] = rows[0];
  assert.equal(engine, 'v2.0.1');
  // No implicit cwd/.tmp, even when a data directory is configured.
  // Windows may report the same directory via its short or expanded name.
  assert.deepEqual(dirs.map(dir => realpathSync.native(dir)), configured ? [realpathSync.native(data)] : []);
  assert.deepEqual(rest, ['', '0 bytes', true, false, ...(configured ? [350] : [])]);
}

try {
  for (const [dir, value] of [[cwd, 999], [data, 350]]) {
    mkdirSync(dir);
    writeFileSync(join(dir, `${steps}.csv`),
      `sep=,\r\nstartDate,unit,value\r\n2025-01-01 12:00:00 +0000,count,${value}\r\n`);
  }
  launch(false);
  launch(true);
} finally {
  rmSync(root, { recursive: true, force: true });
}
