import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QueryCache } from '../core/cache';
import { FileCatalog } from '../db/catalog';
import { HealthDataDB } from '../db/database';
import { TableLoader } from '../db/loader';
import { defaultRegistry } from '../importers';
import { writeCsv } from '../test-helpers/csv-fixtures';
import { HealthQueryTool } from './health-query';
import { HealthReportTool } from './health-report';
import { HealthSchemaTool } from './health-schema';

const steps = 'HKQuantityTypeIdentifierStepCount';
const first = `${steps}_2026-01-01.csv`;
const second = `${steps}_2026-01-02.csv`;
const header = 'type,startDate,endDate,unit,value';
const rows = [
  `${steps},2026-01-01 08:00:00 +0000,2026-01-01 08:00:00 +0000,count,10`,
  `${steps},2026-01-02 08:00:00 +0000,2026-01-02 08:00:00 +0000,count,20`
];
const query = `SELECT COUNT(*) AS n, SUM(value) AS total FROM ${steps}`;

let dataDir: string;
let db: HealthDataDB;
let catalog: FileCatalog;
let loader: TableLoader;
let queries: HealthQueryTool;
let reports: HealthReportTool;
let schema: HealthSchemaTool;

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'health-cache-'));
  writeCsv(dataDir, first, header, [rows[0]]);
  db = new HealthDataDB({ dataDir, maxMemoryMB: 512 });
  await db.initialize();
  catalog = new FileCatalog(dataDir, defaultRegistry());
  await catalog.initialize();
  loader = new TableLoader(db, catalog);
  const cache = new QueryCache(2);
  queries = new HealthQueryTool(db, cache, loader);
  reports = new HealthReportTool(db, cache, catalog, loader);
  schema = new HealthSchemaTool(db, catalog, loader);
});

afterEach(async () => {
  await db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const report = (includeCoverage?: boolean) => reports.execute({
  report_type: 'custom', start_date: '2026-01-01', end_date: '2026-01-02',
  include_metrics: ['activity'], include_coverage: includeCoverage
});
const tables = () => queries.execute({ query: 'SHOW TABLES' });

function replaceExport(): void {
  rmSync(join(dataDir, first));
  writeCsv(dataDir, second, header, rows);
}

test('identical SQL reflects a new dated export loaded by health_schema', async () => {
  expect((await queries.execute({ query })).rows).toEqual([[1n, 10]]);
  replaceExport();
  await schema.execute();
  expect(await db.execute(query)).toEqual([{ n: 2n, total: 30 }]);
  expect((await queries.execute({ query })).rows).toEqual([[2n, 30]]);
});

test('a report reloads its metric after refresh before consulting the cache', async () => {
  const before = (await report(true)).sections[0];
  expect(before.data.totalSteps).toBe(10);
  expect(before.coverage).toEqual({ daysWithRows: 1, daysUsed: 1, daysExcluded: 0, daysWithoutRows: 1 });
  replaceExport();
  await catalog.refresh();
  const after = (await report(true)).sections[0];
  expect(after.data.totalSteps).toBe(30);
  expect(after.coverage).toEqual({ daysWithRows: 2, daysUsed: 2, daysExcluded: 0, daysWithoutRows: 0 });
});

test('unchanged tables still allow cache hits for both tools', async () => {
  await queries.execute({ query });
  await report();
  await catalog.refresh();

  const execute = db.execute.bind(db);
  const statements: string[] = [];
  db.execute = async sql => {
    statements.push(sql);
    return execute(sql);
  };
  await queries.execute({ query });
  await report();
  expect((await report(true)).sections[0].coverage.daysUsed).toBe(1);
  expect((await report(false)).sections[0]).not.toHaveProperty('coverage');
  expect(statements).toEqual([]);
});

test('heart-rate coverage shares one aggregate across flag values and loads no steps', async () => {
  writeCsv(dataDir, 'HKQuantityTypeIdentifierHeartRate.csv', 'startDate,unit,value', [
    '2026-01-01 08:00:00 +0000,bpm,60'
  ]);
  await catalog.refresh();
  await loader.ensureTableLoaded('hkquantitytypeidentifierheartrate');
  const execute = db.execute.bind(db);
  let reads = 0;
  db.execute = async sql => {
    reads++;
    return execute(sql);
  };
  const args = {
    report_type: 'custom' as const, start_date: '2026-01-01', end_date: '2026-01-02', include_metrics: ['heart_rate']
  };
  const original = await reports.execute(args);
  const extended = await reports.execute({ ...args, include_coverage: true });
  expect(extended.sections[0].coverage.daysUsed).toBe(1);
  expect(original.sections[0]).not.toHaveProperty('coverage');
  expect(reads).toBe(1);
  expect(catalog.getEntry(steps.toLowerCase())?.loaded).toBe(false);
});

test('metadata sees a drop during eviction and a subsequent cold load', async () => {
  expect((await tables()).rows).toEqual([]);
  await loader.ensureTableLoaded(steps);
  expect((await tables()).rows).toEqual([[steps.toLowerCase()]]);

  // Read after DuckDB drops the table but before the loader finishes eviction.
  const run = db.run.bind(db);
  let duringDrop: string[][] | undefined;
  db.run = async sql => {
    await run(sql);
    duringDrop = (await tables()).rows;
  };
  await loader.unloadTable(steps);
  db.run = run;
  expect(duringDrop).toEqual([]);
  expect((await tables()).rows).toEqual([]);
  await loader.ensureTableLoaded(steps);
  expect((await tables()).rows).toEqual([[steps.toLowerCase()]]);
});

test('a failed replacement cannot reuse old rows or leave cached metadata behind', async () => {
  await queries.execute({ query });
  expect((await tables()).rows).toEqual([[steps.toLowerCase()]]);
  rmSync(join(dataDir, first));
  writeCsv(dataDir, second, 'unit,value', ['count,20']);
  await catalog.refresh();
  await expect(queries.execute({ query })).rejects.toThrow('no startDate column');
  expect((await tables()).rows).toEqual([]);

  writeCsv(dataDir, second, header, rows);
  expect((await queries.execute({ query })).rows).toEqual([[2n, 30]]);
});

test('a late query cannot overwrite a newer result for the same SQL', async () => {
  const execute = db.execute.bind(db);
  let reads = 0;
  db.execute = async sql => {
    const result = await execute(sql);
    if (sql === query && ++reads === 1) {
      // Finish a second request before delivering the first request's rows.
      replaceExport();
      await catalog.refresh();
      expect((await queries.execute({ query })).rows).toEqual([[2n, 30]]);
    }
    return result;
  };
  expect((await queries.execute({ query })).rows).toEqual([[1n, 10]]);
  expect((await queries.execute({ query })).rows).toEqual([[2n, 30]]);
  expect(reads).toBe(2);
});
