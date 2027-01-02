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
let nodePath: string;

beforeAll(() => {
  buildDir = mkdtempSync(join(process.cwd(), 'node_modules', '.health-query-stdio-build-'));
  dataDir = mkdtempSync(join(process.cwd(), 'node_modules', '.health-query-stdio-data-'));
  // Version manager shims may need the parent's HOME to select the real Node binary.
  nodePath = execFileSync('node', ['-p', 'process.execPath'], { encoding: 'utf8' }).trim();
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
      '@duckdb/node-api'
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
  memory?: string;
}

function startServer({ directory, cwd = buildDir, timezone = 'UTC', memory = '512' }: ServerOptions) {
  // No CLI arguments or inherited health configuration, even on a developer's machine.
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: cwd, TZ: timezone, MAX_MEMORY_MB: memory };
  if (directory) env.HEALTH_DATA_DIR = directory;
  const child = spawn(nodePath, [serverPath], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let nextId = 1;
  const stdoutLines: string[] = [];
  const waiters = new Map<number, (response: JsonRpcResponse | Error) => void>();
  let buffer = '';
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-2048);
  });
  const failPending = (error: Error) => {
    for (const waiter of waiters.values()) waiter(error);
    waiters.clear();
  };
  child.on('error', failPending);
  child.stdin.on('error', failPending);
  child.on('close', (code, signal) => {
    failPending(new Error(`MCP server exited (${signal ?? code}) before responding. ${stderr}`));
  });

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
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`Timed out waiting for ${method} response ${id}. ${stderr}`));
      }, 5_000);
      waiters.set(id, (response) => {
        clearTimeout(timeout);
        if (response instanceof Error) reject(response);
        else resolve(response);
      });
      send({ jsonrpc: '2.0', id, method, params });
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

  const callJson = async (name: string, args: JsonRpcObject = {}) =>
    JSON.parse(toolText(await request('tools/call', { name, arguments: args })));

  const readResource = async (uri: string) => {
    const response = await request('resources/read', { uri });
    expect(response.error).toBeUndefined();
    // SAFETY: check the returned resource and parse its text as JSON.
    const result = response.result as { contents: Array<{ text: string }> };
    expect(result.contents).toHaveLength(1);
    expect(result.contents[0]).toMatchObject({ uri, mimeType: 'application/json' });
    return JSON.parse(result.contents[0].text);
  };

  const waitForExit = () => once(child, 'close', { signal: AbortSignal.timeout(5_000) });
  return { stdoutLines, initialize, request, callJson, readResource, close, child, waitForExit };
}

function toolText(response: JsonRpcResponse): string {
  expect(response.error).toBeUndefined();
  // SAFETY: verify the single MCP text block before reading it.
  const result = response.result as { isError?: boolean; content: Array<{ type: string; text: string }> };
  expect(result.isError).not.toBe(true);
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

async function expectTools(session: ReturnType<typeof startServer>) {
  const listing = await session.request('tools/list');
  expect(listing.error).toBeUndefined();
  // SAFETY: check the public input schema for each named tool below.
  const { tools } = listing.result as { tools: JsonRpcObject[] };
  expect(tools.find(tool => tool.name === 'health_schema')).toMatchObject({
    inputSchema: { type: 'object', additionalProperties: false }
  });
  expect(tools.find(tool => tool.name === 'health_query')).toMatchObject({
    inputSchema: {
      required: ['query'],
      properties: {
        query: { type: 'string' },
        format: { enum: expect.arrayContaining(['json', 'csv', 'summary']) }
      }
    }
  });
  expect(tools.find(tool => tool.name === 'health_report')).toMatchObject({
    inputSchema: {
      required: ['report_type'],
      properties: {
        report_type: { enum: expect.arrayContaining(['weekly', 'monthly', 'custom']) },
        start_date: { type: 'string', format: 'date' },
        end_date: { type: 'string', format: 'date' },
        include_metrics: { type: 'array', items: { type: 'string' } },
        include_coverage: { type: 'boolean', default: false }
      }
    }
  });
}

describe('built MCP stdio', () => {
  test('a malformed line is recoverable but a fatal framing error releases open stdin', async () => {
    const session = startServer({});
    try {
      await session.initialize();
      session.child.stdin.write('invalid JSON\n');
      await expectTools(session);
      const exit = session.waitForExit();
      // One byte beyond the SDK buffer, without a newline or EOF.
      session.child.stdin.write(Buffer.alloc(10 * 1024 * 1024 + 1, 32));
      expect(await exit).toEqual([1, null]);
    } finally {
      await session.close();
    }
  }, 20_000);

  for (const reader of ['slow', 'disconnect', 'SIGTERM', 'SIGINT']) {
    test(`buffered Node pipe after EOF: ${reader}`, () => {
      const client = join(process.cwd(), 'src', 'test-helpers', 'stdio-reader.mjs');
      execFileSync(nodePath, [client, serverPath, reader], {
        cwd: buildDir, env: { PATH: process.env.PATH, HOME: buildDir, MAX_MEMORY_MB: '512' },
        stdio: 'pipe', timeout: 10_000
      });
    }, 15_000);
  }

  test('preserves clock, interval and nested result types on the JSON wire', async () => {
    const session = startServer({});
    try {
      await session.initialize();
      const result = await session.callJson('health_query', {
        query: `SELECT 1234567890123456789::BIGINT AS n,
          [TIME '01:02:03.004', NULL] AS times, INTERVAL '1 second' AS elapsed,
          {'day': DATE '2025-01-01', 'bits': '101'::BIT} AS sample,
          TIMESTAMP '1969-12-31 23:59:59.999999' AS pre_epoch, DATE 'infinity' AS unbounded,
          row(1, 2) AS pair`
      });
      expect(result.rows).toEqual([[
        '1234567890123456789', ['01:02:03.004', null], { months: 0, days: 0, micros: 1000000 },
        { day: '2025-01-01T00:00:00.000Z', bits: '101' }, '1970-01-01T00:00:00.000Z', null, [1, 2]
      ]]);
    } finally {
      await session.close();
    }
  }, 20_000);

  test('EOF drains accepted requests and exits without a signal', async () => {
    const directory = mkdtempSync(join(dataDir, 'eof-'));
    writeCsv(directory, 'HKQuantityTypeIdentifierStepCount.csv', 'startDate,unit,value', [
      '2025-01-01 12:00:00 +0000,count,350'
    ]);
    const session = startServer({ directory });
    try {
      await session.initialize();
      const finished = Promise.all([
        session.waitForExit(),
        session.callJson('health_query', { query: 'SELECT value FROM HKQuantityTypeIdentifierStepCount' }),
        session.request('tools/call', { name: 'health_query', arguments: { query: 'SELECT * FROM nonexistent' } })
      ]);
      session.child.stdin.end();
      const [exit, result, rejected] = await finished;
      expect(exit).toEqual([0, null]);
      expect(result.rows).toEqual([[350]]);
      expect(rejected.error?.message).toContain('does not exist');
    } finally {
      await session.close();
    }
  }, 20_000);

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    test(`${signal} exits cleanly with stdin still open`, async () => {
      const session = startServer({});
      try {
        await session.initialize();
        const exit = session.waitForExit();
        session.child.kill(signal);
        expect(await exit).toEqual([0, null]);
      } finally {
        await session.close();
      }
    }, 20_000);
  }

  test('database initialization failure exits nonzero without protocol output', async () => {
    const session = startServer({ memory: 'invalid' });
    try {
      expect(await session.waitForExit()).toEqual([1, null]);
      expect(session.stdoutLines).toEqual([]);
    } finally {
      await session.close();
    }
  }, 20_000);

  test('without HEALTH_DATA_DIR, tools remain discoverable but a CSV in the cwd is not connected', async () => {
    const cwd = mkdtempSync(join(dataDir, 'unconfigured-'));
    writeCsv(cwd, 'HKQuantityTypeIdentifierStepCount.csv', 'startDate,unit,value', [
      '2025-01-01 12:00:00 +0000,count,999'
    ]);
    const session = startServer({ cwd });
    try {
      await session.initialize();
      await expectTools(session);
      expect(await session.readResource('health://tables')).toMatchObject({ totalTables: 0, tables: [] });
      expect(await session.callJson('health_schema')).toMatchObject({
        error: expect.any(String), suggestion: expect.stringContaining('HEALTH_DATA_DIR')
      });
      const missing = await session.request('tools/call', {
        name: 'health_query', arguments: { query: 'SELECT value FROM HKQuantityTypeIdentifierStepCount' }
      });
      expect(missing.error?.message).toMatch(/StepCount.*does not exist/i);
    } finally {
      await session.close();
    }
  }, 20_000);

  test('lists JSON resources and resolves the advertised prompt arguments', async () => {
    const session = startServer({ directory: mkdtempSync(join(dataDir, 'discovery-')) });
    try {
      await session.initialize();
      const resources = await session.request('resources/list');
      for (const uri of ['health://schema', 'health://tables']) {
        expect(resources.result).toMatchObject({
          resources: expect.arrayContaining([expect.objectContaining({ uri, mimeType: 'application/json' })])
        });
      }
      const prompts = await session.request('prompts/list');
      for (const [name, argument, value] of [
        ['weekly_summary', 'start_date', '2025-01-06'],
        ['sleep_analysis', 'days', '23'],
        ['workout_progress', 'days', '47']
      ]) {
        expect(prompts.result).toMatchObject({
          prompts: expect.arrayContaining([expect.objectContaining({
            name, arguments: [expect.objectContaining({ name: argument, required: false })]
          })])
        });
        const prompt = await session.request('prompts/get', { name, arguments: { [argument]: value } });
        expect(prompt.result).toMatchObject({
          messages: [{ role: 'user', content: { type: 'text', text: expect.stringContaining(value) } }]
        });
      }
    } finally {
      await session.close();
    }
  }, 20_000);

  test('discovers dated CSVs, loads only queried tables and exposes normalized data and samples', async () => {
    const directory = mkdtempSync(join(dataDir, 'export-'));
    const steps = 'hkquantitytypeidentifierstepcount';
    const sleep = 'hkcategorytypeidentifiersleepanalysis';
    const stage = 'HKCategoryValueSleepAnalysisAsleepCore';
    writeCsv(directory, 'HKQuantityTypeIdentifierStepCount_2025-01-02.csv', 'sourceName,startDate,unit,value', [
      'Watch,2025-01-01 12:00:00 +0000,count,350',
      'Phone,2010-01-01 11:00:00 +0000,count,120'
    ]);
    writeCsv(directory, 'HKCategoryTypeIdentifierSleepAnalysis.csv', 'startDate,endDate,value', [
      `2025-01-01 22:00:00 +0000,2025-01-02 05:30:00 +0000,${stage}`
    ]);
    const session = startServer({ directory });
    try {
      await session.initialize();
      // Rejected requests must not materialize any rows, even on the first call.
      const invalid = await session.request('tools/call', {
        name: 'health_query', arguments: { query: `SELECT * FROM ${steps}`, format: 'xml' }
      });
      expect(invalid.error?.code).toBe(-32602);
      const multiple = await session.request('tools/call', {
        name: 'health_query', arguments: { query: `SELECT * FROM ${steps}; SELECT 1` }
      });
      expect(multiple.error?.message).toContain('Only one DuckDB SELECT-family statement');

      const expectTables = async (stepRows: number | null) => {
        const catalog = await session.readResource('health://tables');
        expect(catalog.totalTables).toBe(2);
        expect(catalog.tables).toHaveLength(2);
        expect(catalog.tables).toEqual(expect.arrayContaining([
          expect.objectContaining({ name: sleep, loaded: false, rowCount: null }),
          expect.objectContaining({ name: steps, loaded: stepRows !== null, rowCount: stepRows })
        ]));
      };
      await expectTables(null);
      expect(await session.callJson('health_query', {
        query: `SELECT sourceName, unit, value FROM ${steps} ORDER BY startDate`
      })).toMatchObject({
        columns: ['sourceName', 'unit', 'value'], rowCount: 2,
        rows: [['Phone', 'count', 120], ['Watch', 'count', 350]]
      });
      await expectTables(2);

      const tool = await session.callJson('health_schema');
      const resource = await session.readResource('health://schema');
      for (const schema of [tool, resource]) {
        expect(schema.availableTables).toEqual(expect.arrayContaining([steps, sleep]));
        expect(schema.tableDetails[steps]).toMatchObject({
          primaryUnit: 'count',
          columns: expect.arrayContaining([expect.objectContaining({ name: 'value', type: 'DOUBLE' })]),
          sampleRows: expect.arrayContaining([expect.objectContaining({ sourceName: 'Watch', value: 350 })])
        });
        expect(schema.tableDetails[sleep].sampleRows).toMatchObject([{ value: null, valueText: stage }]);
      }
      expect(await session.callJson('health_query', {
        query: `SELECT value, valueText, DATE_DIFF('minute', startDate, endDate) AS minutes FROM ${sleep}`
      })).toMatchObject({ columns: ['value', 'valueText', 'minutes'], rows: [[null, stage, '450']] });
    } finally {
      await session.close();
    }
  }, 20_000);

  test('custom reports use timestamps and explicit energy units across workout files', async () => {
    const directory = mkdtempSync(join(dataDir, 'workouts-'));
    const header = 'startDate,endDate,duration,totalEnergyBurned';
    writeCsv(directory, 'HKWorkoutActivityTypeRunning.csv', header, [
      '2025-01-01 08:00:00 +0000,2025-01-01 08:30:00 +0000,999,200 kcal'
    ]);
    writeCsv(directory, 'HKWorkoutActivityTypeCycling.csv', header, [
      '2025-01-02 10:00:00 +0000,2025-01-02 11:00:00 +0000,999,418.4 kJ',
      '2025-01-03 10:00:00 +0000,2025-01-03 11:00:00 +0000,999,50 kcal'
    ]);
    const session = startServer({ directory });
    try {
      await session.initialize();
      const report = await session.callJson('health_report', {
        report_type: 'custom', start_date: '2025-01-01', end_date: '2025-01-02', include_metrics: ['workouts']
      });
      expect(report.period).toMatchObject({ start: '2025-01-01', end: '2025-01-02', days: 2 });
      expect(report.sections).toMatchObject([{
        title: 'Workouts', data: { totalWorkouts: '2', totalHours: 1.5, totalCalories: 300 }
      }]);
      const schema = await session.callJson('health_schema');
      expect(schema.commonPatterns.workouts).toEqual(expect.arrayContaining([
        'hkworkoutactivitytyperunning', 'hkworkoutactivitytypecycling'
      ]));
    } finally {
      await session.close();
    }
  }, 20_000);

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
      await expectTools(session);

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
      const section = (title: string) => original.sections.find((item: JsonRpcObject) => item.title === title);
      expect(section('Heart Rate').data).toMatchObject({ average: 70 });
      expect(section('Activity').data).toMatchObject({ totalSteps: 0 });
      expect(section('Calories').data).toMatchObject({ averageTotalCalories: 150 });
      const extended = await report({ include_coverage: true });
      const disabled = await report({ include_coverage: false });
      for (const item of original.sections) expect(item).not.toHaveProperty('coverage');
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
    const directory = mkdtempSync(join(dataDir, 'concurrent-'));
    writeCsv(directory, 'HKQuantityTypeIdentifierStepCount.csv', 'startDate,unit,value', [
      '2020-01-01 12:00:00 +0000,count,1200'
    ]);
    const session = startServer({ directory });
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

        const instant = `TIMESTAMPTZ '2025-01-01 04:00:00.123456-05'`;
        const nested = `SELECT [${instant}]::TIMESTAMPTZ[1] AS fixed,
          MAP(['t'], [[${instant}]]) AS mapped, [${instant}] AS times`;
        const fixed = '[2025-01-01 09:00:00.123456+00]';
        const mapped = "{t=['2025-01-01 09:00:00.123456+00']}";
        const iso = '2025-01-01T09:00:00.123Z';
        const json = await session.callJson('health_query', { query: nested });
        expect(json.rows).toEqual([[fixed, mapped, [iso]]]);
        const csv = await session.request('tools/call', {
          name: 'health_query', arguments: { query: nested, format: 'csv' }
        });
        expect(toolText(csv)).toBe(`fixed,mapped,times\n${fixed},${mapped},${iso}`);
      } finally {
        await session.close();
      }
    }, 20_000);
  }
});
