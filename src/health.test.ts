import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { MemoryManager } from './core/memory';
import { HealthDataDB } from './db/database';
import { FileCatalog } from './db/catalog';
import { TableLoader } from './db/loader';
import { withHealth, InvalidReportPeriodError } from './health';
import { writeCsv } from './test-helpers/csv-fixtures';

const steps = 'hkquantitytypeidentifierstepcount';
const query = `SELECT value FROM ${steps}`;
let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'health-session-'));
  writeCsv(dataDir, 'HKQuantityTypeIdentifierStepCount.csv', 'startDate,endDate,unit,value', [
    '2025-01-01 12:00:00 +0000,2025-01-01 12:01:00 +0000,count,350'
  ]);
});

afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

describe('withHealth', () => {
  test('shares lazy table state across operations, not across sessions', async () => {
    const cold = { totalTables: 1, tables: [{ name: steps, loaded: false, rowCount: null }] };
    const result = await withHealth({ dataDir }, async health => {
      await expect(health.query({ query: `${query}; SELECT 1` })).rejects.toThrow('Only one DuckDB');
      expect(await health.tables()).toEqual(cold);
      expect(await health.query({ query, format: 'csv' })).toBe('value\n350');
      expect((await health.tables()).tables).toEqual([{ name: steps, loaded: true, rowCount: 1 }]);
      expect((await health.schema()).tableDetails[steps].sampleRows[0].value).toBe(350);
      await expect(health.report({ report_type: 'custom' })).rejects.toBeInstanceOf(InvalidReportPeriodError);
      return health.report({
        report_type: 'custom', start_date: '2025-01-01', end_date: '2025-01-01', include_metrics: ['activity']
      });
    });
    expect(result.sections[0].data.totalSteps).toBe(350);
    expect(await withHealth({ dataDir }, health => health.tables())).toEqual(cold);
  });

  test('an unavailable directory can recover in the same session', async () => {
    const directory = join(dataDir, 'later');
    const warnings: string[] = [];
    await withHealth({ dataDir: directory, onCatalogWarning: warning => warnings.push(warning.kind) }, async health => {
      expect(warnings).toEqual(['unreadable']);
      expect((await health.schema()).suggestion).toContain('HEALTH_DATA_DIR');
      mkdirSync(directory);
      writeCsv(directory, 'HKQuantityTypeIdentifierStepCount.csv', 'startDate,unit,value', [
        '2025-01-01 12:00:00 +0000,count,42'
      ]);
      expect((await health.tables()).totalTables).toBe(1);
      expect((await health.query({ query })).rows).toEqual([[42]]);
    });
  });

  test('operations cannot reopen a finished session', async () => {
    const health = await withHealth({ dataDir }, async session => session);
    await expect(health.query({ query })).rejects.toThrow('Health session is closed');
    await expect(health.tables()).rejects.toThrow('Health session is closed');
  });

  test('callback failure drains a cold query, stops monitoring and closes the database', async () => {
    const stop = spyOn(MemoryManager.prototype, 'stopMonitoring');
    const close = spyOn(HealthDataDB.prototype, 'close');
    const results: string[] = [];
    try {
      await expect(withHealth({ dataDir }, async health => {
        health.query({ query, format: 'csv' }).then(
          csv => results.push(csv), error => results.push(String(error))
        );
        throw new Error('adapter failed');
      })).rejects.toThrow('adapter failed');
      expect(results).toEqual(['value\n350']);
      expect(stop).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      stop.mockRestore();
      close.mockRestore();
    }
  });

  test('shutdown waits for an eviction already started by the memory monitor', async () => {
    const ticked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const interval = spyOn(globalThis, 'setInterval');
    const stop = spyOn(MemoryManager.prototype, 'stopMonitoring');
    const close = spyOn(HealthDataDB.prototype, 'close');
    // Keep the real pressure calculation, but simulate a large table with one row.
    const markLoaded = FileCatalog.prototype.markLoaded;
    const mark = spyOn(FileCatalog.prototype, 'markLoaded').mockImplementation(function (this: FileCatalog, name) {
      markLoaded.call(this, name, 30_000_000);
    });
    const eviction = spyOn(TableLoader.prototype, 'unloadTable').mockImplementation(() => release.promise);
    try {
      const session = withHealth({ dataDir }, async health => {
        await health.query({ query });
        const [tick] = interval.mock.calls[0];
        tick();
        await setImmediate();
        ticked.resolve();
      });
      try {
        await Promise.race([ticked.promise, session]);
        await setImmediate();
        expect(eviction).toHaveBeenCalledWith(steps);
        expect(stop).toHaveBeenCalledTimes(1);
        expect(close).not.toHaveBeenCalled();
      } finally {
        release.resolve();
        await session;
      }
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      interval.mockRestore();
      eviction.mockRestore();
      mark.mockRestore();
      stop.mockRestore();
      close.mockRestore();
    }
  });

  test('initialization failure closes the database without entering the callback', async () => {
    const close = spyOn(HealthDataDB.prototype, 'close');
    let entered = false;
    try {
      await expect(withHealth({ dataDir, maxMemoryMB: NaN }, async () => {
        entered = true;
      })).rejects.toThrow();
      expect(entered).toBe(false);
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      close.mockRestore();
    }
  });
});
