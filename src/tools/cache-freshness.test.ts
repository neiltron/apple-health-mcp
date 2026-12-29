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
  const cache = new QueryCache(1);
  queries = new HealthQueryTool(db, cache, loader);
  reports = new HealthReportTool(db, cache, catalog, loader);
  schema = new HealthSchemaTool(db, catalog, loader);
});

afterEach(async () => {
  await db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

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
  const report = () => reports.execute({
    report_type: 'custom', start_date: '2026-01-01', end_date: '2026-01-02',
    include_metrics: ['activity']
  });
  expect((await report()).sections[0].data.totalSteps).toBe(10);
  replaceExport();
  await catalog.refresh();
  expect((await report()).sections[0].data.totalSteps).toBe(30);
});
