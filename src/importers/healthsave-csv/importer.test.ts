import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HealthDataDB } from '../../db/database';
import { ImporterRegistry, MultipleFormatsError } from '../registry';
import { SimpleCsvImporter } from '../simple-csv/importer';
import { writeCsv, QUANTITY_HEADER } from '../../test-helpers/csv-fixtures';
import {
  escapeField,
  writeHealthSaveCsv,
  type HealthSaveRow
} from '../../test-helpers/healthsave-fixtures';
import { HealthSaveCsvImporter } from './importer';

const importer = new HealthSaveCsvImporter();
const TOTAL = 'Total (deduplicated)';

function row(
  date: string,
  metric: string,
  value: string,
  unit: string,
  source: string
): HealthSaveRow {
  return { date, metric, value, unit, source };
}

const MEDICATION_FIELDS = [
  'Metformin 500mg', 'taken', '500.0', '500.0', 'mg', '2026-03-02T08:00:00+01:00', 'concept-1'
]
  .map(escapeField)
  .join(',');

const ROWS: HealthSaveRow[] = [
  row('2026-03-02T07:15:00+01:00', 'heart_rate', '58.0', 'count/min', 'Apple Watch'),
  row('2026-03-02T07:45:00+01:00', 'heart_rate', '64.0', 'count/min', 'Apple Watch'),
  row('2026-03-02T00:00:00+01:00', 'oxygen_saturation', '97.0', '%', 'Apple Watch'),
  // Daily totals: one deduplicated total plus a per-source breakdown of it.
  row('2026-03-02T00:00:00+01:00', 'step_count', '9000.0', 'count', TOTAL),
  row('2026-03-02T00:00:00+01:00', 'step_count', '6500.0', 'count', 'iPhone'),
  row('2026-03-02T00:00:00+01:00', 'step_count', '5000.0', 'count', 'Apple Watch'),
  // A day with per-source rows only (no total): kept as written.
  row('2026-03-03T00:00:00+01:00', 'step_count', '4000.0', 'count', 'iPhone'),
  row('2026-03-03T00:00:00+01:00', 'step_count', '1000.0', 'count', 'Apple Watch'),
  // Night of 2026-03-01: Core 3 h, Deep 1.5 h, REM 1 h, Awake 0.25 h.
  row('2026-03-02T00:30:00+01:00', 'sleep_core', '3.0', 'hours', 'Apple Watch'),
  row('2026-03-02T03:30:00+01:00', 'sleep_deep', '1.5', 'hours', 'Apple Watch'),
  row('2026-03-02T05:00:00+01:00', 'sleep_rem', '1.0', 'hours', 'Apple Watch'),
  row('2026-03-02T06:00:00+01:00', 'sleep_awake', '0.25', 'hours', 'Apple Watch'),
  row('2026-03-02T00:00:00+01:00', 'sleep_total', '5.5', 'hours', 'HealthKit (deduplicated)'),
  row('2026-03-02T18:00:00+01:00', 'workout_duration', '30.0', 'min', 'Apple Watch (Weights)'),
  row('2026-03-02T18:00:00+01:00', 'workout_calories', '210.0', 'kcal', 'Apple Watch (Weights)'),
  row('2026-03-02T18:00:00+01:00', 'workout_distance', '1200.0', 'm', 'Apple Watch (Weights)'),
  row('2026-03-02T19:00:00+01:00', 'workout_duration', '20.5', 'min', 'iPhone (Yoga)'),
  { ...row('2026-03-02T08:00:00+01:00', 'medication_metformin_500mg', '1.0', 'dose', 'Health'), medication: MEDICATION_FIELDS },
  row('2026-03-02T09:00:00+01:00', 'future_metric', '3.5', 'widgets', 'iPhone'),
  row('2026-03-02T09:00:00+01:00', 'Odd Metric!', '1.0', 'x', 'iPhone')
];

let dataDir: string;
let db: HealthDataDB;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'healthsave-csv-'));
  writeHealthSaveCsv(dataDir, 'healthsave_export_20260304_101500.csv', ROWS);
  writeFileSync(join(dataDir, 'notes.txt'), 'not health data\n');
  db = new HealthDataDB({ dataDir, maxMemoryMB: 256 });
  await db.initialize();
});

afterAll(async () => {
  await db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

async function loadTable(tableName: string): Promise<number> {
  const result = await importer.detect(dataDir);
  const table = result.tables.find((t) => t.tableName === tableName);
  if (!table) throw new Error(`not detected: ${tableName}`);
  return importer.load(db, table);
}

describe('HealthSaveCsvImporter detect', () => {
  test('maps HealthSave metrics to canonical HealthKit table names and kinds', async () => {
    const result = await importer.detect(dataDir);
    const kinds = new Map(result.tables.map((t) => [t.tableName, t.kind]));

    expect(result.claimed).toBe(true);
    expect(kinds.get('hkquantitytypeidentifierheartrate')).toBe('quantity');
    expect(kinds.get('hkquantitytypeidentifierstepcount')).toBe('quantity');
    expect(kinds.get('hkquantitytypeidentifieroxygensaturation')).toBe('quantity');
    expect(kinds.get('hkcategorytypeidentifiersleepanalysis')).toBe('category');
    expect(kinds.get('hkworkoutactivitytype')).toBe('workout');
  });

  test('groups sleep stages, workout rows and medications into one table each', async () => {
    const names = (await importer.detect(dataDir)).tables.map((t) => t.tableName);

    expect(names.filter((n) => n === 'hkcategorytypeidentifiersleepanalysis').length).toBe(1);
    expect(names.filter((n) => n === 'hkworkoutactivitytype').length).toBe(1);
    expect(names.filter((n) => n === 'healthsave_medication_dose').length).toBe(1);
  });

  test('keeps an unmapped metric under an honest table name instead of dropping it', async () => {
    const result = await importer.detect(dataDir);
    const kinds = new Map(result.tables.map((t) => [t.tableName, t.kind]));

    expect(kinds.get('healthsave_future_metric')).toBe('other');
    // HealthSave's own nightly summary is not a sleep stage sample.
    expect(kinds.get('healthsave_sleep_total')).toBe('other');
    // A name that cannot be a table name is skipped, not turned into SQL.
    expect(result.tables.some((t) => t.tableName.includes('odd'))).toBe(false);
  });

  test('claims by header whatever the file is called', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'healthsave-renamed-'));
    try {
      writeHealthSaveCsv(dir, 'my-health.csv', [ROWS[0]]);
      const result = await importer.detect(dir);
      expect(result.claimed).toBe(true);
      expect(result.tables.map((t) => t.tableName)).toEqual([
        'hkquantitytypeidentifierheartrate'
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('claims an export that has only the header', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'healthsave-empty-'));
    try {
      writeHealthSaveCsv(dir, 'healthsave_export_20260304_101500.csv', []);
      expect(await importer.detect(dir)).toEqual({ claimed: true, tables: [] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('does not claim Simple Health Export files, so one format per directory holds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'healthsave-vs-simple-'));
    try {
      writeCsv(dir, 'HKQuantityTypeIdentifierHeartRate.csv', QUANTITY_HEADER, []);
      writeFileSync(join(dir, 'readme.csv'), 'Date,Value\n2026-01-01,1\n');
      expect(await importer.detect(dir)).toEqual({ claimed: false, tables: [] });

      const registry = new ImporterRegistry([new SimpleCsvImporter(), importer]);
      expect((await registry.detectAll(dir)).length).toBe(1);

      writeHealthSaveCsv(dir, 'healthsave_export_20260304_101500.csv', [ROWS[0]]);
      await expect(registry.detectAll(dir)).rejects.toThrow(MultipleFormatsError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('HealthSaveCsvImporter load', () => {
  test('quantity rows get the HealthKit type, typed timestamps and local wall-clock time', async () => {
    expect(await loadTable('hkquantitytypeidentifierheartrate')).toBe(2);

    const rows = await db.execute(`
      SELECT type, sourceName, unit, value, valueText,
             strftime(startDate, '%Y-%m-%d %H:%M:%S') AS started,
             strftime(endDate, '%Y-%m-%d %H:%M:%S') AS ended
      FROM hkquantitytypeidentifierheartrate ORDER BY startDate
    `);
    expect(rows[0]).toEqual({
      type: 'HKQuantityTypeIdentifierHeartRate',
      sourceName: 'Apple Watch',
      unit: 'count/min',
      value: 58,
      valueText: '58.0',
      started: '2026-03-02 07:15:00',
      ended: '2026-03-02 07:15:00'
    });
  });

  test('sleep stages become category labels, with endDate from the hours column', async () => {
    expect(await loadTable('hkcategorytypeidentifiersleepanalysis')).toBe(4);

    const rows = await db.execute(`
      SELECT valueText, value, DATE_DIFF('second', startDate, endDate) AS seconds
      FROM hkcategorytypeidentifiersleepanalysis ORDER BY startDate
    `);
    expect(rows.map((r: any) => r.valueText)).toEqual([
      'HKCategoryValueSleepAnalysisAsleepCore',
      'HKCategoryValueSleepAnalysisAsleepDeep',
      'HKCategoryValueSleepAnalysisAsleepREM',
      'HKCategoryValueSleepAnalysisAwake'
    ]);
    expect(rows.every((r: any) => r.value === null)).toBe(true);
    expect(rows.map((r: any) => Number(r.seconds))).toEqual([10800, 5400, 3600, 900]);

    // The asleep filter the tools use leaves 5.5 hours: the Awake segment and
    // the nightly sleep_total summary do not add to it.
    const asleep = await db.execute(`
      SELECT SUM(DATE_DIFF('second', startDate, endDate)) / 3600.0 AS hours
      FROM hkcategorytypeidentifiersleepanalysis WHERE LOWER(valueText) LIKE '%asleep%'
    `);
    expect(Number(asleep[0].hours)).toBe(5.5);
  });

  test('keeps the nightly sleep_total as its own table', async () => {
    expect(await loadTable('healthsave_sleep_total')).toBe(1);
    const rows = await db.execute('SELECT type, value, unit FROM healthsave_sleep_total');
    expect(rows).toEqual([{ type: 'sleep_total', value: 5.5, unit: 'hours' }]);
  });

  test('daily totals load once: the per-source breakdown of a total is dropped', async () => {
    expect(await loadTable('hkquantitytypeidentifierstepcount')).toBe(3);

    const rows = await db.execute(`
      SELECT strftime(startDate, '%Y-%m-%d') AS day, SUM(value) AS steps
      FROM hkquantitytypeidentifierstepcount GROUP BY day ORDER BY day
    `);
    // 9000 for the day with a total (not 9000 + 6500 + 5000); a day with only
    // per-source rows keeps them, so 4000 + 1000.
    expect(rows.map((r: any) => [r.day, r.steps])).toEqual([
      ['2026-03-02', 9000],
      ['2026-03-03', 5000]
    ]);
  });

  test('percent metrics keep the values and unit HealthSave exported', async () => {
    await loadTable('hkquantitytypeidentifieroxygensaturation');
    const rows = await db.execute(
      'SELECT value, unit FROM hkquantitytypeidentifieroxygensaturation'
    );
    expect(rows).toEqual([{ value: 97, unit: '%' }]);
  });

  test('workout rows join back into one row per workout with HealthKit type names', async () => {
    expect(await loadTable('hkworkoutactivitytype')).toBe(2);

    const rows = await db.execute(`
      SELECT type, sourceName, totalEnergyBurned, totalDistance, totalElevationGain,
             CAST(DATE_DIFF('second', startDate, endDate) AS INTEGER) AS seconds
      FROM hkworkoutactivitytype ORDER BY startDate
    `);
    expect(rows).toEqual([
      {
        type: 'HKWorkoutActivityTypeTraditionalStrengthTraining',
        sourceName: 'Apple Watch',
        totalEnergyBurned: 210,
        totalDistance: 1200,
        totalElevationGain: null,
        seconds: 1800
      },
      {
        type: 'HKWorkoutActivityTypeYoga',
        sourceName: 'iPhone',
        totalEnergyBurned: null,
        totalDistance: null,
        totalElevationGain: null,
        seconds: 1230
      }
    ]);
  });

  test('medication dose events keep their detail columns', async () => {
    expect(await loadTable('healthsave_medication_dose')).toBe(1);
    const rows = await db.execute(`
      SELECT type, value, medicationName, medicationStatus, doseQuantity, medicationUnit,
             strftime(scheduledDate, '%Y-%m-%d %H:%M:%S') AS scheduled
      FROM healthsave_medication_dose
    `);
    expect(rows).toEqual([
      {
        type: 'medication_metformin_500mg',
        value: 1,
        medicationName: 'Metformin 500mg',
        medicationStatus: 'taken',
        doseQuantity: 500,
        medicationUnit: 'mg',
        scheduled: '2026-03-02 08:00:00'
      }
    ]);
  });

  test('an unmapped metric loads under its own table with its raw name as type', async () => {
    expect(await loadTable('healthsave_future_metric')).toBe(1);
    const rows = await db.execute('SELECT type, value, unit FROM healthsave_future_metric');
    expect(rows).toEqual([{ type: 'future_metric', value: 3.5, unit: 'widgets' }]);
  });

  test('quoted fields and an export with only the original five columns load', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'healthsave-columns-'));
    const dirDb = new HealthDataDB({ dataDir: dir, maxMemoryMB: 256 });
    await dirDb.initialize();
    try {
      writeHealthSaveCsv(dir, 'healthsave_export_20260304_101500.csv', [
        row('2026-03-02T07:15:00Z', 'heart_rate', '58.0', 'count/min', 'Dr. "Q", Clinic')
      ]);
      writeFileSync(
        join(dir, 'healthsave_export_20250101_000000.csv'),
        'Date,Metric,Value,Unit,Source\n2025-01-01T07:15:00Z,body_mass,80.5,kg,Scale\n'
      );
      const result = await importer.detect(dir);

      const heartRate = result.tables.find((t) => t.tableName.endsWith('heartrate'));
      await importer.load(dirDb, heartRate!);
      const quoted = await dirDb.execute(`
        SELECT sourceName FROM ${heartRate!.tableName}
      `);
      expect(quoted[0].sourceName).toBe('Dr. "Q", Clinic');

      const bodyMass = result.tables.find((t) => t.tableName.endsWith('bodymass'));
      expect(await importer.load(dirDb, bodyMass!)).toBe(1);
    } finally {
      await dirDb.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
