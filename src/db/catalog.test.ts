import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileCatalog, projectTableInfo, readTablesResource } from './catalog';
import { defaultRegistry } from '../importers';
import { ImporterRegistry, MultipleFormatsError } from '../importers/registry';
import { SimpleCsvImporter } from '../importers/simple-csv/importer';
import { makeToggleableImporter } from '../test-helpers/fake-importer';
import {
  writeCsv,
  formatTimestamp,
  daysAgo,
  QUANTITY_HEADER,
  WORKOUT_HEADER
} from '../test-helpers/csv-fixtures';

function quantityRow(): string {
  const start = formatTimestamp(daysAgo(1));
  return `HKQuantityTypeIdentifierHeartRate,Apple Watch,10.0,Watch7,1,${start},${start},count/min,72`;
}

function workoutRow(type: string): string {
  const start = formatTimestamp(daysAgo(1));
  return `${type},Apple Watch,10.0,${start},${start},1800,400,5.5`;
}

let dataDir: string;
let catalog: FileCatalog;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'health-catalog-test-'));

  writeCsv(dataDir, 'HKQuantityTypeIdentifierHeartRate.csv', QUANTITY_HEADER, [quantityRow()]);
  writeCsv(dataDir, 'HKWorkoutActivityType.csv', WORKOUT_HEADER, [
    workoutRow('HKWorkoutActivityTypeRunning')
  ]);
  writeCsv(dataDir, 'HKWorkoutActivityTypeRunning.csv', WORKOUT_HEADER, [
    workoutRow('HKWorkoutActivityTypeRunning')
  ]);

  // Neither of these should be catalogued.
  writeFileSync(join(dataDir, 'notes.txt'), 'not health data\n');
  writeCsv(dataDir, 'Workout.csv', WORKOUT_HEADER, [workoutRow('HKWorkoutActivityTypeCycling')]);

  catalog = new FileCatalog(dataDir, defaultRegistry());
  await catalog.initialize();
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe('FileCatalog scanning', () => {
  test('catalogues a quantity export', () => {
    expect(catalog.getAllTables()).toContain('hkquantitytypeidentifierheartrate');
  });

  test('catalogues a single file workout export', () => {
    expect(catalog.getAllTables()).toContain('hkworkoutactivitytype');
  });

  test('catalogues a per type workout export', () => {
    expect(catalog.getAllTables()).toContain('hkworkoutactivitytyperunning');
  });

  test('records the path for a workout export', () => {
    expect(catalog.getEntry('hkworkoutactivitytyperunning')?.path).toBe(
      join(dataDir, 'HKWorkoutActivityTypeRunning.csv')
    );
  });

  test('strips filename suffixes from the table name', async () => {
    const suffixDir = mkdtempSync(join(tmpdir(), 'health-catalog-suffix-'));
    writeCsv(
      suffixDir,
      'HKQuantityTypeIdentifierHeartRate_2026-07-212_11-19-16_SimpleHealthExportCSV.csv',
      QUANTITY_HEADER,
      [quantityRow()]
    );
    writeCsv(
      suffixDir,
      'HKWorkoutActivityTypeCycling_2026-07-212_11-19-21_SimpleHealthExportCSV.csv',
      WORKOUT_HEADER,
      [workoutRow('HKWorkoutActivityTypeCycling')]
    );

    const suffixCatalog = new FileCatalog(suffixDir, defaultRegistry());
    await suffixCatalog.initialize();

    expect(suffixCatalog.getAllTables()).toContain('hkquantitytypeidentifierheartrate');
    expect(suffixCatalog.getAllTables()).toContain('hkworkoutactivitytypecycling');
    rmSync(suffixDir, { recursive: true, force: true });
  });

  test('ignores files that are not health exports', () => {
    const tables = catalog.getAllTables();
    expect(tables).not.toContain('notes');
    expect(tables).not.toContain('workout');
  });
});

describe('FileCatalog refresh', () => {
  test('picks up a file written after initialize', async () => {
    const lateDir = mkdtempSync(join(tmpdir(), 'health-catalog-late-'));
    const lateCatalog = new FileCatalog(lateDir, defaultRegistry());
    await lateCatalog.initialize();
    expect(lateCatalog.getAllTables()).toEqual([]);

    writeCsv(lateDir, 'HKQuantityTypeIdentifierStepCount.csv', QUANTITY_HEADER, [quantityRow()]);
    await lateCatalog.refresh();

    expect(lateCatalog.getAllTables()).toContain('hkquantitytypeidentifierstepcount');
    rmSync(lateDir, { recursive: true, force: true });
  });

  test('preserves loaded state for tables it already knows', async () => {
    catalog.markLoaded('hkquantitytypeidentifierheartrate', 42);
    await catalog.refresh();

    const entry = catalog.getEntry('hkquantitytypeidentifierheartrate');
    expect(entry?.loaded).toBe(true);
    expect(entry?.rowCount).toBe(42);
  });

  test('keeps entries for files that disappear', async () => {
    const goneDir = mkdtempSync(join(tmpdir(), 'health-catalog-gone-'));
    writeCsv(goneDir, 'HKQuantityTypeIdentifierHeartRate.csv', QUANTITY_HEADER, [quantityRow()]);

    const goneCatalog = new FileCatalog(goneDir, defaultRegistry());
    await goneCatalog.initialize();
    goneCatalog.markLoaded('hkquantitytypeidentifierheartrate', 7);

    rmSync(join(goneDir, 'HKQuantityTypeIdentifierHeartRate.csv'));
    await goneCatalog.refresh();

    const entry = goneCatalog.getEntry('hkquantitytypeidentifierheartrate');
    expect(entry?.loaded).toBe(true);
    expect(entry?.rowCount).toBe(7);
    rmSync(goneDir, { recursive: true, force: true });
  });

  test('resolves duplicate canonical names to the last directory entry', async () => {
    const dupDir = mkdtempSync(join(tmpdir(), 'health-catalog-dup-'));
    // Two suffixed exports of the same metric map to one table name.
    writeCsv(dupDir, 'HKQuantityTypeIdentifierHeartRate_2026-01-01.csv', QUANTITY_HEADER, [
      quantityRow()
    ]);
    writeCsv(dupDir, 'HKQuantityTypeIdentifierHeartRate_2026-07-21.csv', QUANTITY_HEADER, [
      quantityRow()
    ]);

    const dupCatalog = new FileCatalog(dupDir, defaultRegistry());
    await dupCatalog.initialize();

    // readdir order is what the old catalog used; the last entry wins.
    const { readdirSync } = await import('node:fs');
    const matching = readdirSync(dupDir).filter((f) => f.endsWith('.csv'));
    const expected = join(dupDir, matching[matching.length - 1]);

    expect(dupCatalog.getAllTables()).toEqual(['hkquantitytypeidentifierheartrate']);
    expect(dupCatalog.getEntry('hkquantitytypeidentifierheartrate')?.path).toBe(expected);
    rmSync(dupDir, { recursive: true, force: true });
  });
});

describe('FileCatalog entry metadata', () => {
  test('attaches kind and importer to entries', () => {
    expect(catalog.getEntry('hkquantitytypeidentifierheartrate')?.kind).toBe('quantity');
    expect(catalog.getEntry('hkworkoutactivitytype')?.kind).toBe('workout');
    expect(catalog.getEntry('hkworkoutactivitytype')?.importer).toBeDefined();
  });

  test('projectTableInfo strips path, importer, and kind from serialized output', () => {
    const projected = projectTableInfo(catalog.getTableInfo());

    expect(projected.length).toBeGreaterThan(0);
    for (const row of projected) {
      expect(Object.keys(row).sort()).toEqual(['loaded', 'name', 'rowCount']);
    }
    // Sorted by name, matching the health://tables contract.
    const names = projected.map((row) => row.name);
    expect(names).toEqual([...names].sort());
  });
});

describe('FileCatalog multi-format conflict', () => {
  test('startup conflict persists across unrelated scan errors, keeps health://tables unchanged, and clears when a resource read rescans a single format', async () => {
    const mixedDir = mkdtempSync(join(tmpdir(), 'health-catalog-startup-conflict-'));
    try {
      writeCsv(mixedDir, 'HKQuantityTypeIdentifierHeartRate.csv', QUANTITY_HEADER, [quantityRow()]);

      const fake = makeToggleableImporter('claim');
      const registry = new ImporterRegistry([new SimpleCsvImporter(), fake.importer]);
      const mixedCatalog = new FileCatalog(mixedDir, registry);

      // Startup finds multiple formats: catalog stays empty and conflict is recorded.
      await expect(mixedCatalog.initialize()).rejects.toThrow(MultipleFormatsError);
      expect(mixedCatalog.getAllTables()).toEqual([]);

      const conflict = mixedCatalog.getScanConflict();
      expect(conflict?.formats).toEqual(['Simple Health Export CSV', 'Fake JSON Export']);
      expect(conflict?.message).toContain('separate directories');

      // health://tables keeps its exact { totalTables, tables } contract during a conflict.
      const tablesDuringConflict = await readTablesResource(mixedCatalog);
      expect(Object.keys(tablesDuringConflict).sort()).toEqual(['tables', 'totalTables']);
      expect(tablesDuringConflict).toEqual({ totalTables: 0, tables: [] });
      expect(mixedCatalog.getScanConflict()).toEqual(conflict);

      // An unrelated scan error does not clear the recorded conflict.
      fake.setMode('throw');
      await expect(mixedCatalog.refresh()).rejects.toThrow('Failed to catalog');
      expect(mixedCatalog.getScanConflict()).toEqual(conflict);

      const tablesDuringError = await readTablesResource(mixedCatalog);
      expect(Object.keys(tablesDuringError).sort()).toEqual(['tables', 'totalTables']);
      expect(tablesDuringError).toEqual({ totalTables: 0, tables: [] });
      expect(mixedCatalog.getScanConflict()).toEqual(conflict);

      // Let readTablesResource itself drive recovery (no explicit refresh first):
      // it rescans, clears the conflict, populates the catalog, and keeps its shape.
      fake.setMode('quiet');
      const tablesAfterRecovery = await readTablesResource(mixedCatalog);
      expect(mixedCatalog.getScanConflict()).toBeNull();
      expect(mixedCatalog.getAllTables()).toEqual(['hkquantitytypeidentifierheartrate']);
      expect(Object.keys(tablesAfterRecovery).sort()).toEqual(['tables', 'totalTables']);
      expect(tablesAfterRecovery).toEqual({
        totalTables: 1,
        tables: [{ name: 'hkquantitytypeidentifierheartrate', loaded: false, rowCount: null }]
      });
    } finally {
      rmSync(mixedDir, { recursive: true, force: true });
    }
  });

  test('conflict after a valid scan keeps the existing catalog and health://tables contract, survives unrelated scan errors, and clears on a single-format scan', async () => {
    const mixedDir = mkdtempSync(join(tmpdir(), 'health-catalog-mixed-'));
    try {
      writeCsv(mixedDir, 'HKQuantityTypeIdentifierHeartRate.csv', QUANTITY_HEADER, [quantityRow()]);

      const fake = makeToggleableImporter('quiet');
      const registry = new ImporterRegistry([new SimpleCsvImporter(), fake.importer]);
      const mixedCatalog = new FileCatalog(mixedDir, registry);

      // Clean scan first: catalog populated, no conflict.
      await mixedCatalog.initialize();
      expect(mixedCatalog.getScanConflict()).toBeNull();
      expect(mixedCatalog.getAllTables()).toEqual(['hkquantitytypeidentifierheartrate']);

      // A second format appears along with a new CSV: refresh fails, existing
      // catalog and loaded state are kept untouched, and the conflict is recorded.
      mixedCatalog.markLoaded('hkquantitytypeidentifierheartrate', 3);
      writeCsv(mixedDir, 'HKQuantityTypeIdentifierStepCount.csv', QUANTITY_HEADER, [quantityRow()]);
      fake.setMode('claim');
      await expect(mixedCatalog.refresh()).rejects.toThrow(MultipleFormatsError);

      const conflict = mixedCatalog.getScanConflict();
      expect(conflict?.formats).toEqual(['Simple Health Export CSV', 'Fake JSON Export']);
      expect(conflict?.message).toContain('separate directories');
      expect(mixedCatalog.getAllTables()).toEqual(['hkquantitytypeidentifierheartrate']);
      expect(mixedCatalog.getEntry('hkquantitytypeidentifierheartrate')?.loaded).toBe(true);
      expect(mixedCatalog.getEntry('hkquantitytypeidentifierheartrate')?.rowCount).toBe(3);

      // health://tables keeps the existing tables and unchanged response fields.
      const tablesDuringConflict = await readTablesResource(mixedCatalog);
      expect(Object.keys(tablesDuringConflict).sort()).toEqual(['tables', 'totalTables']);
      expect(tablesDuringConflict).toEqual({
        totalTables: 1,
        tables: [{ name: 'hkquantitytypeidentifierheartrate', loaded: true, rowCount: 3 }]
      });
      expect(mixedCatalog.getScanConflict()).toEqual(conflict);

      // A later scan failure with a different cause must not clear the conflict
      // or disturb the existing catalog.
      fake.setMode('throw');
      await expect(mixedCatalog.refresh()).rejects.toThrow('Failed to catalog');
      expect(mixedCatalog.getScanConflict()).toEqual(conflict);
      expect(mixedCatalog.getAllTables()).toEqual(['hkquantitytypeidentifierheartrate']);
      expect(mixedCatalog.getEntry('hkquantitytypeidentifierheartrate')?.loaded).toBe(true);
      expect(mixedCatalog.getEntry('hkquantitytypeidentifierheartrate')?.rowCount).toBe(3);

      // Removing the second format clears the conflict on the next single-format
      // scan, preserves previously loaded state, and picks up newly added tables.
      fake.setMode('quiet');
      await mixedCatalog.refresh();
      expect(mixedCatalog.getScanConflict()).toBeNull();
      expect(mixedCatalog.getAllTables().sort()).toEqual([
        'hkquantitytypeidentifierheartrate',
        'hkquantitytypeidentifierstepcount'
      ]);
      expect(mixedCatalog.getEntry('hkquantitytypeidentifierheartrate')?.loaded).toBe(true);
      expect(mixedCatalog.getEntry('hkquantitytypeidentifierheartrate')?.rowCount).toBe(3);
    } finally {
      rmSync(mixedDir, { recursive: true, force: true });
    }
  });

  test('a clean scan with a single zero-table format or an empty directory clears a recorded conflict', async () => {
    const mixedDir = mkdtempSync(join(tmpdir(), 'health-catalog-clear-conflict-'));
    try {
      const csvFile = 'HKQuantityTypeIdentifierHeartRate.csv';
      writeCsv(mixedDir, csvFile, QUANTITY_HEADER, [quantityRow()]);

      const fake = makeToggleableImporter('claim');
      const registry = new ImporterRegistry([new SimpleCsvImporter(), fake.importer]);
      const mixedCatalog = new FileCatalog(mixedDir, registry);

      await expect(mixedCatalog.initialize()).rejects.toThrow(MultipleFormatsError);
      expect(mixedCatalog.getScanConflict()).not.toBeNull();

      // Remove the CSV so only the claiming zero-table format remains: a single
      // recognized format with zero tables is a clean scan and clears the conflict.
      rmSync(join(mixedDir, csvFile));
      await mixedCatalog.refresh();
      expect(mixedCatalog.getScanConflict()).toBeNull();

      // Re-introduce the conflict, then clear all exports so zero formats claim
      // the directory: an empty directory no longer has a format conflict.
      writeCsv(mixedDir, csvFile, QUANTITY_HEADER, [quantityRow()]);
      await expect(mixedCatalog.refresh()).rejects.toThrow(MultipleFormatsError);
      expect(mixedCatalog.getScanConflict()).not.toBeNull();

      rmSync(join(mixedDir, csvFile));
      fake.setMode('quiet');
      await mixedCatalog.refresh();
      expect(mixedCatalog.getScanConflict()).toBeNull();
    } finally {
      rmSync(mixedDir, { recursive: true, force: true });
    }
  });
});
