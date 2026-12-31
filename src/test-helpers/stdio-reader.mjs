// Use a Node parent: Bun's subprocess bridge can buffer a full response
// despite pausing the parent stream, masking OS pipe backpressure.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const [, , serverPath, reader] = process.argv;
const child = spawn(process.execPath, [serverPath], { stdio: 'pipe', timeout: 5_000, killSignal: 'SIGKILL' });
let diagnostics = '';
child.stderr.on('data', chunk => { diagnostics += chunk; });
try {
  const exit = once(child, 'close');
  const ready = once(child.stdout, 'readable');
  const query = "SELECT repeat('a', 2000000) AS payload";
  child.stdin.end(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'health_query', arguments: { query, format: 'csv' } }
  }) + '\n');
  await ready;
  assert.ok(child.stdout.readableLength > 0 && child.stdout.readableLength < 2_000_000);
  if (reader === 'SIGTERM' || reader === 'SIGINT') {
    // Stay connected but never read. Give the child a turn to handle the
    // first signal before sending the other; EOF must not count as a signal.
    const second = reader === 'SIGTERM' ? 'SIGINT' : 'SIGTERM';
    assert.ok(child.kill(reader));
    await delay(150);
    assert.equal(child.signalCode, null);
    assert.equal(child.exitCode, null);
    assert.ok(child.kill(second));
    assert.deepEqual(await exit, [null, second]);
  } else if (reader === 'disconnect') {
    child.stdout.destroy();
    assert.deepEqual(await exit, [1, null]);
  } else {
    let response = '';
    for await (const chunk of child.stdout) response += chunk;
    assert.deepEqual(await exit, [0, null]);
    assert.ok(JSON.parse(response).result.content[0].text === 'payload\n' + 'a'.repeat(2_000_000));
  }
  assert.doesNotMatch(diagnostics, /Unhandled|EPIPE|ECONNRESET/);
} finally {
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
}
