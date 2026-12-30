import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { version } from '../../package.json';
import { writeCsv } from '../test-helpers/csv-fixtures';

type JsonRpcValue = string | number | boolean | null | JsonRpcObject | JsonRpcValue[];

interface JsonRpcObject {
  [key: string]: JsonRpcValue;
}

interface JsonRpcResponse {
  jsonrpc: string;
  id?: number;
  result?: JsonRpcValue;
  error?: {
    code: number;
    message: string;
  };
}

let buildDir: string;
let dataDir: string;
let serverPath: string;

beforeAll(() => {
  buildDir = mkdtempSync(join(process.cwd(), 'node_modules', '.health-query-stdio-build-'));
  dataDir = mkdtempSync(join(process.cwd(), 'node_modules', '.health-query-stdio-data-'));
  execFileSync(
    'bun',
    [
      'build',
      'src/server.ts',
      '--outdir',
      buildDir,
      '--target',
      'node',
      '--format',
      'esm',
      '--external',
      'duckdb'
    ],
    { cwd: process.cwd(), stdio: 'pipe' }
  );
  serverPath = join(buildDir, 'server.js');
});

afterAll(() => {
  rmSync(buildDir, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

interface ServerOptions {
  directory?: string;
  cwd?: string;
  timezone?: string;
}

function startServer({ directory, cwd = buildDir, timezone = 'UTC' }: ServerOptions) {
  // No CLI arguments or inherited health configuration, even on a developer's machine.
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: cwd, TZ: timezone, MAX_MEMORY_MB: '512' };
  if (directory) env.HEALTH_DATA_DIR = directory;
  const child = spawn('node', [serverPath], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.resume();
  let nextId = 1;
  const stdoutLines: string[] = [];
  const waiters = new Map<number, (response: JsonRpcResponse) => void>();
  let buffer = '';

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';

    for (const line of lines) {
      if (line.length === 0) continue;
      stdoutLines.push(line);
      try {
        // SAFETY: the test server is the producer; required response fields are
        // checked before use and malformed lines remain in stdoutLines.
        const response = JSON.parse(line) as JsonRpcResponse;
        if (response.id === undefined) continue;
        const waiter = waiters.get(response.id);
        if (waiter) {
          waiters.delete(response.id);
          waiter(response);
        }
      } catch {
        // Retain native/non-protocol output for the assertions below.
      }
    }
  });

  const send = (message: JsonRpcObject) => {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  };

  const request = (method: string, params: JsonRpcObject = {}): Promise<JsonRpcResponse> => {
    const id = nextId++;
    send({ jsonrpc: '2.0', id, method, params });
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`Timed out waiting for JSON-RPC response ${id}`));
      }, 5_000);
      waiters.set(id, (response) => {
        clearTimeout(timeout);
        resolve(response);
      });
    });
  };

  const close = async () => {
    await stopChild(child);
    if (buffer.length > 0) stdoutLines.push(buffer);
    for (const line of stdoutLines) {
      // SAFETY: parsing and checking the protocol version is the assertion under test.
      const record = JSON.parse(line) as JsonRpcResponse;
      expect(record.jsonrpc).toBe('2.0');
    }
  };

  const initialize = async () => {
    const initialized = await request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'health-query-stdio-test', version: '1.0.0' }
    });
    expect(initialized.error).toBeUndefined();
    expect(initialized.result).toMatchObject({
      protocolVersion: '2025-06-18',
      serverInfo: { name: 'apple-health-mcp', version },
      capabilities: { tools: {}, resources: {}, prompts: {} }
    });
    send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
  };

  return { stdoutLines, initialize, request, close };
}

function toolText(response: JsonRpcResponse): string {
  expect(response.error).toBeUndefined();
  // SAFETY: verify the single MCP text block before reading it.
  const result = response.result as { content: Array<{ type: string; text: string }> };
  expect(result.content).toHaveLength(1);
  expect(result.content[0].type).toBe('text');
  return result.content[0].text;
}

async function stopChild(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, 'close', { signal: AbortSignal.timeout(3_000) });
  child.kill('SIGINT');
  try {
    await closed;
  } catch (error) {
    if (!(error instanceof Error) || error.name !== 'AbortError') throw error;
    const killed = once(child, 'close', { signal: AbortSignal.timeout(1_000) });
    child.kill('SIGKILL');
    await killed;
  }
}

describe('built MCP stdio', () => {
  test('rejects stdout logging and keeps the following query on the JSON-RPC stream', async () => {
    const session = startServer({ directory: dataDir });
    const marker = 'health-query-native-stdout-marker';
    let logging: JsonRpcResponse | undefined;
    let serializedSql: JsonRpcResponse | undefined;
    let benign: JsonRpcResponse | undefined;

    try {
      await session.initialize();

      logging = await session.request('tools/call', {
        name: 'health_query',
        arguments: {
          query: "SELECT * FROM enable_logging(storage := 'stdout')"
        }
      });
      serializedSql = await session.request('tools/call', {
        name: 'health_query',
        arguments: {
          query: "SELECT * FROM json_execute_serialized_sql('{}')"
        }
      });
      benign = await session.request('tools/call', {
        name: 'health_query',
        arguments: { query: `SELECT 1 /* ${marker} */` }
      });
    } finally {
      await session.close();
    }

    expect(logging).toBeDefined();
    expect(logging!.error).toBeDefined();
    expect(logging!.error!.message).toContain('restricted operational function');
    expect(serializedSql).toBeDefined();
    expect(serializedSql!.error).toBeDefined();
    expect(serializedSql!.error!.message).toContain('restricted operational function');
    expect(benign).toBeDefined();
    expect(benign!.error).toBeUndefined();

    for (const line of session.stdoutLines) {
      expect(line).not.toContain(marker);
      expect(line.toLowerCase()).not.toContain('querylog');
    }
  }, 20_000);

  test('health_report advertises and validates optional boolean coverage over stdio', async () => {
    const reportDir = mkdtempSync(join(dataDir, 'report-'));
    const stamp = '2025-01-01 12:00:00 +0000';
    for (const [metric, value] of [
      ['HeartRate', 'bpm,70'], ['StepCount', 'count,0'],
      ['ActiveEnergyBurned', 'kcal,50'], ['BasalEnergyBurned', 'kcal,100']
    ]) {
      writeCsv(reportDir, `HKQuantityTypeIdentifier${metric}.csv`, 'startDate,endDate,unit,value', [
        `${stamp},${stamp},${value}`
      ]);
    }
    const session = startServer({ directory: reportDir, timezone: 'Europe/Berlin' });
    try {
      await session.initialize();
      const listing = await session.request('tools/list', {});
      // SAFETY: the server returns a list of tool descriptions; check the report schema below.
      const { tools } = listing.result as { tools: JsonRpcObject[] };
      expect(tools.find(tool => tool.name === 'health_report')).toMatchObject({
        inputSchema: { properties: { include_coverage: { type: 'boolean', default: false } } }
      });

      const args = { report_type: 'custom', start_date: '2025-01-01', end_date: '2025-01-01' };
      const call = (options: JsonRpcObject) => session.request('tools/call', {
        name: 'health_report', arguments: { ...args, ...options }
      });
      for (const invalid of ['true', 1, null]) {
        const rejected = await call({ include_coverage: invalid });
        expect(rejected.error?.code).toBe(-32602);
        expect(rejected.error?.message).toContain('include_coverage');
      }
      for (const dates of [
        { start_date: '2025-03-05', end_date: '2025-3-6' },
        { start_date: '2025-02-29', end_date: '2025-03-01' },
        { start_date: '2025-03-06', end_date: '2025-03-05' }
      ]) {
        const rejected = await call({ ...dates, include_coverage: true });
        expect(rejected.error?.code).toBe(-32602);
      }
      const report = async (options: JsonRpcObject) => JSON.parse(toolText(await call(options)));
      const original = await report({});
      const extended = await report({ include_coverage: true });
      const disabled = await report({ include_coverage: false });
      for (const section of original.sections) expect(section).not.toHaveProperty('coverage');
      expect(disabled.sections).toEqual(original.sections);
      expect(extended.summary).toBe(original.summary);
      const day = { daysWithRows: 1, daysUsed: 1, daysExcluded: 0, daysWithoutRows: 0 };
      expect(extended.sections).toEqual([
        { ...original.sections[0], coverage: day },
        { ...original.sections[1], coverage: day },
        original.sections[2],
        original.sections[3],
        { ...original.sections[4], coverage: { active: day, basal: day, pairedDays: 1 } }
      ]);
    } finally {
      await session.close();
    }
  }, 20_000);

  test('concurrent cold requests can both read StepCount', async () => {
    writeCsv(dataDir, 'HKQuantityTypeIdentifierStepCount.csv', 'startDate,unit,value', [
      '2020-01-01 12:00:00 +0000,count,1200'
    ]);
    const session = startServer({ directory: dataDir });
    try {
      await session.initialize();

      const query = () => session.request('tools/call', {
        name: 'health_query',
        arguments: { query: 'SELECT value FROM HKQuantityTypeIdentifierStepCount', format: 'csv' }
      });
      const responses = await Promise.all([query(), query()]);
      for (const response of responses) {
        expect(response.error).toBeUndefined();
        expect(response.result).toMatchObject({ content: [{ type: 'text', text: 'value\n1200' }] });
      }
    } finally {
      await session.close();
    }
  }, 20_000);

  for (const timezone of ['UTC', 'America/New_York']) {
    test(`returns CSV text and consistent dates in ${timezone}`, async () => {
      const session = startServer({ directory: dataDir, timezone });
      try {
        await session.initialize();

        const query = `SELECT TIMESTAMP '2026-07-27 00:30:00.123' AS sample,
          DATE '2026-07-27' AS day, 'say "hi",' || chr(10) || 'next' AS label,
          42::BIGINT AS count, NULL AS missing`;
        const texts: Record<string, string> = {};
        for (const format of ['csv', 'json', 'summary']) {
          const response = await session.request('tools/call', {
            name: 'health_query', arguments: { query, format }
          });
          texts[format] = toolText(response);
        }
        expect(texts.csv).toBe('sample,day,label,count,missing\n2026-07-27T00:30:00.123Z,2026-07-27T00:00:00.000Z,"say ""hi"",\nnext",42,');
        const rows = [['2026-07-27T00:30:00.123Z', '2026-07-27T00:00:00.000Z', 'say "hi",\nnext', '42', null]];
        expect(JSON.parse(texts.json).rows).toEqual(rows);
        expect(JSON.parse(texts.summary).sampleRows).toEqual(rows);
      } finally {
        await session.close();
      }
    }, 20_000);
  }
});
