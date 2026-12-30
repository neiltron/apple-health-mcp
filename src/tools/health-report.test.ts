import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HealthDataDB } from '../db/database';
import { FileCatalog } from '../db/catalog';
import { defaultRegistry } from '../importers';
import { TableLoader } from '../db/loader';
import { QueryCache } from '../core/cache';
import { HealthReportTool } from './health-report';
import {
  writeCsv,
  formatTimestamp,
  daysAgo,
  QUANTITY_HEADER,
  CATEGORY_HEADER,
  WORKOUT_HEADER
} from '../test-helpers/csv-fixtures';

const SLEEP_NIGHTS = 10;
const ASLEEP_HOURS_PER_NIGHT = 8;
const IN_BED_HOURS_PER_NIGHT = 9;
const WORKOUT_MINUTES = 30;

// Pin a time of day so every row for a night lands on the same calendar date.
function dayAt(days: number, hours: number, minutes: number = 0): Date {
  const date = daysAgo(days);
  date.setUTCHours(hours, minutes, 0, 0);
  return date;
}

function writeFixtures(dir: string, options: { heartRateOnly?: boolean } = {}): void {
  const heartRateRows: string[] = [];
  for (let day = 1; day <= 14; day++) {
    for (let i = 0; i < 6; i++) {
      const stamp = formatTimestamp(dayAt(day, 9 + i));
      heartRateRows.push(
        `HKQuantityTypeIdentifierHeartRate,Apple Watch,10.0,Watch7,1,${stamp},${stamp},count/min,${60 + i * 3}`
      );
    }
  }
  writeCsv(dir, 'HKQuantityTypeIdentifierHeartRate.csv', QUANTITY_HEADER, heartRateRows);

  if (options.heartRateOnly) return;

  // Each night: three asleep stages summing to 8 hours (00:30-08:30) plus an
  // InBed row spanning 9 hours that the report must exclude.
  const sleepRows: string[] = [];
  for (let day = 1; day <= SLEEP_NIGHTS; day++) {
    const stages: Array<[string, number, number]> = [
      ['HKCategoryValueSleepAnalysisAsleepCore', 0, 4],
      ['HKCategoryValueSleepAnalysisAsleepDeep', 4, 6],
      ['HKCategoryValueSleepAnalysisAsleepREM', 6, 8]
    ];
    for (const [label, offsetStart, offsetEnd] of stages) {
      const start = formatTimestamp(dayAt(day, 0, 30 + offsetStart * 60));
      const end = formatTimestamp(dayAt(day, 0, 30 + offsetEnd * 60));
      sleepRows.push(
        `HKCategoryTypeIdentifierSleepAnalysis,Apple Watch,10.0,Watch7,1,${start},${end},${label}`
      );
    }
    const inBedStart = formatTimestamp(dayAt(day, 0, 0));
    const inBedEnd = formatTimestamp(dayAt(day, 0, IN_BED_HOURS_PER_NIGHT * 60));
    sleepRows.push(
      `HKCategoryTypeIdentifierSleepAnalysis,Apple Watch,10.0,Watch7,1,${inBedStart},${inBedEnd},HKCategoryValueSleepAnalysisInBed`
    );
  }
  writeCsv(dir, 'HKCategoryTypeIdentifierSleepAnalysis.csv', CATEGORY_HEADER, sleepRows);

  // Two per-type workout exports. The duration column holds minutes while the
  // timestamps span WORKOUT_MINUTES minutes, so a report that trusts duration
  // gets a wildly different total.
  for (const [file, type] of [
    ['HKWorkoutActivityTypeRunning.csv', 'HKWorkoutActivityTypeRunning'],
    ['HKWorkoutActivityTypeCycling.csv', 'HKWorkoutActivityTypeCycling']
  ]) {
    const rows: string[] = [];
    for (let day = 1; day <= 5; day++) {
      const start = formatTimestamp(dayAt(day, 17));
      const end = formatTimestamp(dayAt(day, 17, WORKOUT_MINUTES));
      rows.push(`${type},Apple Watch,10.0,${start},${end},${WORKOUT_MINUTES},400,5.5`);
    }
    writeCsv(dir, file, WORKOUT_HEADER, rows);
  }

  const stepRows: string[] = [];
  for (let day = 1; day <= 14; day++) {
    const stamp = formatTimestamp(dayAt(day, 12));
    stepRows.push(
      `HKQuantityTypeIdentifierStepCount,iPhone,18.0,iPhone15,1,${stamp},${stamp},count,${8000 + day * 10}`
    );
  }
  writeCsv(dir, 'HKQuantityTypeIdentifierStepCount.csv', QUANTITY_HEADER, stepRows);

  const activeRows: string[] = [];
  const basalRows: string[] = [];
  for (let day = 1; day <= 14; day++) {
    const stamp = formatTimestamp(dayAt(day, 13));
    activeRows.push(
      `HKQuantityTypeIdentifierActiveEnergyBurned,Apple Watch,10.0,Watch7,1,${stamp},${stamp},kcal,500`
    );
    basalRows.push(
      `HKQuantityTypeIdentifierBasalEnergyBurned,Apple Watch,10.0,Watch7,1,${stamp},${stamp},kcal,1600`
    );
  }
  writeCsv(dir, 'HKQuantityTypeIdentifierActiveEnergyBurned.csv', QUANTITY_HEADER, activeRows);
  writeCsv(dir, 'HKQuantityTypeIdentifierBasalEnergyBurned.csv', QUANTITY_HEADER, basalRows);
}

function sectionByTitle(report: any, title: string): any {
  return report.sections.find((section: any) => section.title === title);
}

let dataDir: string;
let db: HealthDataDB;
let report: any;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'health-report-test-'));
  writeFixtures(dataDir);

  // Cold server: nothing loaded before the report runs.
  db = new HealthDataDB({ dataDir, maxMemoryMB: 512 });
  await db.initialize();
  const catalog = new FileCatalog(dataDir, defaultRegistry());
  await catalog.initialize();
  const loader = new TableLoader(db, catalog);
  const cache = new QueryCache(100);

  const reportTool = new HealthReportTool(db, cache, catalog, loader);
  report = await reportTool.execute({ report_type: 'weekly' });
});

afterAll(async () => {
  await db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('HealthReportTool on a cold server', () => {
  test('returns every section without a prior query', () => {
    const titles = report.sections.map((section: any) => section.title);
    expect(titles).toEqual(['Heart Rate', 'Activity', 'Sleep', 'Workouts', 'Calories']);
    expect(report.summary.length).toBeGreaterThan(0);
  });

  test('reports plausible heart rate numbers', () => {
    const data = sectionByTitle(report, 'Heart Rate').data;
    expect(Number(data.average)).toBeGreaterThan(50);
    expect(Number(data.average)).toBeLessThan(120);
    expect(Number(data.totalReadings)).toBeGreaterThan(0);
    expect(Number(data.daysWithData)).toBe(7);
  });

  test('reports plausible activity numbers', () => {
    const data = sectionByTitle(report, 'Activity').data;
    expect(Number(data.activeDays)).toBe(7);
    expect(Number(data.averageDailySteps)).toBeGreaterThan(1000);
    expect(Number(data.totalSteps)).toBeGreaterThan(Number(data.averageDailySteps));
  });

  test('reports plausible calorie numbers', () => {
    const data = sectionByTitle(report, 'Calories').data;
    expect(Number(data.averageActiveCalories)).toBe(500);
    expect(Number(data.averageBasalCalories)).toBe(1600);
    expect(Number(data.averageTotalCalories)).toBe(2100);
  });
});

describe('HealthReportTool sleep', () => {
  test('sums asleep stage durations from timestamps', () => {
    const data = sectionByTitle(report, 'Sleep').data;
    expect(Number(data.averageHours)).toBeCloseTo(ASLEEP_HOURS_PER_NIGHT, 1);
    expect(Number(data.nightsTracked)).toBe(7);
  });

  test('excludes InBed rows', () => {
    const data = sectionByTitle(report, 'Sleep').data;
    expect(Number(data.averageHours)).not.toBeCloseTo(IN_BED_HOURS_PER_NIGHT, 1);
    expect(Number(data.maximumHours)).toBeCloseTo(ASLEEP_HOURS_PER_NIGHT, 1);
  });
});

describe('HealthReportTool workouts', () => {
  test('aggregates across every per-type workout table', () => {
    const data = sectionByTitle(report, 'Workouts').data;
    expect(Number(data.totalWorkouts)).toBe(10);
    expect(Number(data.workoutTypes)).toBe(2);
    // The two 30-minute records each day coincide, and their bare 400s
    // don't establish a unit. Neither is a basis for claiming 4000 kcal.
    expect(data.totalCalories).toBeNull();
    expect(data.distinctHours).toBe(2.5);
    expect(sectionByTitle(report, 'Workouts').summary).toContain('overlap');
  });

  test('derives hours from timestamps, not the duration column', () => {
    const data = sectionByTitle(report, 'Workouts').data;
    const expectedHours = (10 * WORKOUT_MINUTES * 60) / 3600;
    expect(Number(data.totalHours)).toBeCloseTo(expectedHours, 1);
    // Reading the duration column as seconds would give 0.1 hours.
    expect(Number(data.totalHours)).not.toBeCloseTo((10 * WORKOUT_MINUTES) / 3600, 1);
  });
});

describe('HealthReportTool over a historical period', () => {
  test('reports data from an export that contains only old rows', async () => {
    const oldDir = mkdtempSync(join(tmpdir(), 'health-report-old-'));

    // Fixed 2019 dates: the wall clock must not change this result.
    const rows: string[] = [];
    for (let day = 1; day <= 7; day++) {
      const stamp = `2019-04-0${day} 09:00:00 +0000`;
      rows.push(
        `HKQuantityTypeIdentifierHeartRate,Apple Watch,10.0,Watch7,1,${stamp},${stamp},count/min,${64 + day}`
      );
    }
    writeCsv(oldDir, 'HKQuantityTypeIdentifierHeartRate.csv', QUANTITY_HEADER, rows);

    const oldDb = new HealthDataDB({ dataDir: oldDir, maxMemoryMB: 512 });
    await oldDb.initialize();
    const catalog = new FileCatalog(oldDir, defaultRegistry());
    await catalog.initialize();
    const loader = new TableLoader(oldDb, catalog);
    const reportTool = new HealthReportTool(oldDb, new QueryCache(100), catalog, loader);

    const result = await reportTool.execute({
      report_type: 'custom',
      start_date: '2019-04-01',
      end_date: '2019-04-30',
      include_metrics: ['heart_rate']
    });

    const data = sectionByTitle(result, 'Heart Rate').data;
    expect(Number(data.totalReadings)).toBe(7);
    expect(Number(data.daysWithData)).toBe(7);

    await oldDb.close();
    rmSync(oldDir, { recursive: true, force: true });
  });
});

test('custom dates must be real and ordered before loading; leap day is inclusive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'health-report-period-'));
  const database = new HealthDataDB({ dataDir: dir, maxMemoryMB: 512 });
  try {
    quantities(dir, 'HeartRate', [
      'Watch,2024-02-29 12:00:00 +0000,2024-02-29 12:00:00 +0000,bpm,75'
    ]);
    await database.initialize();
    const catalog = new FileCatalog(dir, defaultRegistry());
    await catalog.initialize();
    const tool = new HealthReportTool(database, new QueryCache(100), catalog, new TableLoader(database, catalog));
    const custom = (start: string, end: string, coverage: boolean) => tool.execute({
      report_type: 'custom', start_date: start, end_date: end, include_coverage: coverage
    });

    await expect(custom('2025-03-05', '2025-3-6', true)).rejects.toThrow('YYYY-MM-DD');
    await expect(custom('2025-02-29', '2025-03-01', false)).rejects.toThrow('YYYY-MM-DD');
    await expect(custom('2025-01-01', '2025-13-01', true)).rejects.toThrow('YYYY-MM-DD');
    await expect(custom('2025-03-06', '2025-03-05', true)).rejects.toThrow('on or before');
    expect(catalog.getLoadedTables()).toEqual([]);

    const leap = await custom('2024-02-29', '2024-03-01', true);
    expect(leap.period.days).toBe(2);
    expect(sectionByTitle(leap, 'Heart Rate').coverage).toEqual({
      daysWithRows: 1, daysUsed: 1, daysExcluded: 0, daysWithoutRows: 1
    });
  } finally {
    await database.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('HealthReportTool when a table cannot load', () => {
  test('fails the report instead of calling the metric absent', async () => {
    const brokenDir = mkdtempSync(join(tmpdir(), 'health-report-broken-'));
    writeFixtures(brokenDir, { heartRateOnly: true });

    const brokenDb = new HealthDataDB({ dataDir: brokenDir, maxMemoryMB: 512 });
    await brokenDb.initialize();
    const catalog = new FileCatalog(brokenDir, defaultRegistry());
    await catalog.initialize();

    // Point the catalog entry at a file that does not exist so the load throws.
    const entry = catalog.getEntry('hkquantitytypeidentifierheartrate')!;
    entry.path = join(brokenDir, 'does-not-exist.csv');

    const loader = new TableLoader(brokenDb, catalog);
    const reportTool = new HealthReportTool(brokenDb, new QueryCache(100), catalog, loader);

    await expect(
      reportTool.execute({ report_type: 'weekly', include_metrics: ['heart_rate'] })
    ).rejects.toThrow(/hkquantitytypeidentifierheartrate/);

    await brokenDb.close();
    rmSync(brokenDir, { recursive: true, force: true });
  });
});

describe('HealthReportTool with a missing metric', () => {
  test('says so instead of dropping the section', async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'health-report-empty-'));
    writeFixtures(emptyDir, { heartRateOnly: true });

    const emptyDb = new HealthDataDB({ dataDir: emptyDir, maxMemoryMB: 512 });
    await emptyDb.initialize();
    const catalog = new FileCatalog(emptyDir, defaultRegistry());
    await catalog.initialize();
    const loader = new TableLoader(emptyDb, catalog);
    const reportTool = new HealthReportTool(emptyDb, new QueryCache(100), catalog, loader);

    const result = await reportTool.execute({
      report_type: 'weekly',
      include_metrics: ['workouts']
    });

    expect(result.sections.length).toBe(1);
    expect(result.sections[0].title).toBe('Workouts');
    expect(result.sections[0].summary).toBe('No workouts data available');

    await emptyDb.close();
    rmSync(emptyDir, { recursive: true, force: true });
  });
});

describe('HealthReportTool workout kind exclusion', () => {
  test('selects only workout-kind tables, not workout-named quantity or other tables', async () => {
    const kindDir = mkdtempSync(join(tmpdir(), 'health-report-kind-'));
    writeFixtures(kindDir, { heartRateOnly: true });

    // One genuine workout table with two workouts.
    const rows: string[] = [];
    for (let day = 1; day <= 2; day++) {
      const start = formatTimestamp(dayAt(day, 17));
      const end = formatTimestamp(dayAt(day, 17, WORKOUT_MINUTES));
      rows.push(`HKWorkoutActivityTypeRunning,Apple Watch,10.0,${start},${end},${WORKOUT_MINUTES},400,5.5`);
    }
    writeCsv(kindDir, 'HKWorkoutActivityTypeRunning.csv', WORKOUT_HEADER, rows);

    // Recognized but unverified family: contains "workout", kind is `other`,
    // and must not feed the workout section.
    const start = formatTimestamp(dayAt(3, 17));
    const end = formatTimestamp(dayAt(3, 17, WORKOUT_MINUTES));
    writeCsv(kindDir, 'HKWorkoutTypeIdentifierTest.csv', WORKOUT_HEADER, [
      `HKWorkoutTypeIdentifierTest,Apple Watch,10.0,${start},${end},${WORKOUT_MINUTES},400,5.5`
    ]);

    const kindDb = new HealthDataDB({ dataDir: kindDir, maxMemoryMB: 512 });
    await kindDb.initialize();
    const kindCatalog = new FileCatalog(kindDir, defaultRegistry());
    await kindCatalog.initialize();
    const kindLoader = new TableLoader(kindDb, kindCatalog);
    const kindReport = await new HealthReportTool(
      kindDb,
      new QueryCache(100),
      kindCatalog,
      kindLoader
    ).execute({ report_type: 'weekly' });

    const data = sectionByTitle(kindReport, 'Workouts').data;
    expect(Number(data.totalWorkouts)).toBe(2);
    expect(Number(data.workoutTypes)).toBe(1);

    await kindDb.close();
    rmSync(kindDir, { recursive: true, force: true });
  });
});

async function customReport(write: (dir: string) => void, includeCoverage = false) {
  const dir = mkdtempSync(join(tmpdir(), 'health-report-accuracy-'));
  const database = new HealthDataDB({ dataDir: dir, maxMemoryMB: 512 });
  try {
    write(dir);
    await database.initialize();
    const catalog = new FileCatalog(dir, defaultRegistry());
    await catalog.initialize();
    const loader = new TableLoader(database, catalog);
    return await new HealthReportTool(database, new QueryCache(100), catalog, loader).execute({
      report_type: 'custom', start_date: '2025-01-01', end_date: '2025-01-03',
      include_coverage: includeCoverage
    });
  } finally {
    await database.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('sleep counts legacy and current asleep labels but not Awake or InBed', async () => {
  const result = await customReport(dir => {
    const sleep = 'HKCategoryTypeIdentifierSleepAnalysis';
    writeCsv(dir, `${sleep}.csv`, CATEGORY_HEADER, [
      `${sleep},Watch,,,,2025-01-01 01:00:00 +0000,2025-01-01 07:00:00 +0000,HKCategoryValueSleepAnalysisAsleep`,
      `${sleep},Watch,,,,2025-01-02 00:00:00 +0000,2025-01-02 01:00:00 +0000,HKCategoryValueSleepAnalysisAsleepUnspecified`,
      `${sleep},Watch,,,,2025-01-02 01:00:00 +0000,2025-01-02 05:00:00 +0000,HKCategoryValueSleepAnalysisAsleepCore`,
      `${sleep},Watch,,,,2025-01-02 05:00:00 +0000,2025-01-02 05:30:00 +0000,HKCategoryValueSleepAnalysisAwake`,
      `${sleep},Watch,,,,2025-01-02 05:30:00 +0000,2025-01-02 06:30:00 +0000,HKCategoryValueSleepAnalysisAsleepDeep`,
      `${sleep},Watch,,,,2025-01-02 06:30:00 +0000,2025-01-02 08:30:00 +0000,HKCategoryValueSleepAnalysisAsleepREM`,
      `${sleep},Watch,,,,2025-01-03 00:00:00 +0000,2025-01-03 09:00:00 +0000,HKCategoryValueSleepAnalysisInBed`
    ]);
  });
  const data = sectionByTitle(result, 'Sleep').data;
  expect(Number(data.nightsTracked)).toBe(2);
  expect(data.minimumHours).toBe(6);
  expect(data.maximumHours).toBe(8);
  expect(data.averageHours).toBe(7);
});

test('sleep unions nested, duplicate and overlapping stages but not adjacent start dates', async () => {
  const result = await customReport(dir => {
    const sleep = 'HKCategoryTypeIdentifierSleepAnalysis';
    writeCsv(dir, `${sleep}.csv`, CATEGORY_HEADER, [
      `${sleep},Watch,,,,2025-01-01 22:00:00 +0000,2025-01-02 02:00:00 +0000,asleep`,
      `${sleep},Phone,,,,2025-01-01 22:00:00 +0000,2025-01-02 02:00:00 +0000,asleep`,
      `${sleep},Watch,,,,2025-01-01 23:00:00 +0000,2025-01-02 00:00:00 +0000,asleepCore`,
      `${sleep},Watch,,,,2025-01-02 01:00:00 +0000,2025-01-02 04:00:00 +0000,asleepREM`,
      `${sleep},Watch,,,,2025-01-02 04:00:00 +0000,2025-01-02 05:00:00 +0000,asleepDeep`,
      `${sleep},Watch,,,,2025-01-02 05:00:00 +0000,2025-01-02 08:00:00 +0000,awake`,
      `${sleep},Watch,,,,2025-01-02 10:00:00 +0000,2025-01-02 09:00:00 +0000,asleep`,
      `${sleep},Watch,,,,2025-01-03 01:00:00 +0000,2025-01-03 01:00:00 +0000,asleep`,
      `${sleep},Watch,,,,2025-01-03 02:00:00 +0000,,asleep`,
      `${sleep},Watch,,,,2025-01-03 03:00:00 +0000,2025-01-03 07:00:00 +0000,inBed`
    ]);
  });
  const data = sectionByTitle(result, 'Sleep').data;
  expect(Number(data.nightsTracked)).toBe(2);
  expect(data.minimumHours).toBe(1);
  expect(data.maximumHours).toBe(6);
  expect(data.averageHours).toBe(3.5);
  expect(result.summary).toContain('excluded 3 asleep intervals');
});

test('all invalid asleep intervals are distinguished from missing sleep data', async () => {
  const result = await customReport(dir => writeCsv(dir, 'HKCategoryTypeIdentifierSleepAnalysis.csv',
    'startDate,endDate,value', [
      '2025-01-01 01:00:00 +0000,,asleep',
      '2025-01-01 02:00:00 +0000,2025-01-01 02:00:00 +0000,asleepDeep',
      '2025-01-01 03:00:00 +0000,2025-01-01 02:00:00 +0000,asleepCore',
      '2025-01-01 04:00:00 +0000,,awake'
    ]));
  const { data, summary } = sectionByTitle(result, 'Sleep');
  expect(data.averageHours).toBeNull();
  expect(data.minimumHours).toBeNull();
  expect(data.maximumHours).toBeNull();
  expect(Number(data.nightsTracked)).toBe(0);
  expect(summary).toContain('Sleep duration unavailable');
  expect(summary).toContain('excluded 3 asleep intervals');
});

function quantities(dir: string, metric: string, rows: string[]): void {
  const type = `HKQuantityTypeIdentifier${metric}`;
  writeCsv(dir, `${type}.csv`, 'type,sourceName,startDate,endDate,unit,value',
    rows.map(row => `${type},${row}`));
}

describe('report coverage', () => {
  test('uses local start dates and counts a mixed heart-rate day once as used', async () => {
    const result = await customReport(dir => quantities(dir, 'HeartRate', [
      'Watch,2024-12-31 23:30:00 -0500,2024-12-31 23:30:00 -0500,bpm,120',
      'Watch,2025-01-01 00:30:00 +0500,2025-01-01 00:30:00 +0500,bpm,60',
      'Phone,2025-01-01 01:00:00 +0500,2025-01-01 01:00:00 +0500,count,900',
      'Phone,2025-01-02 01:00:00 +0000,2025-01-02 01:00:00 +0000,bpm,',
      'Watch,2025-01-03 23:00:00 -0500,2025-01-03 23:00:00 -0500,bpm,-10',
      'Watch,2025-01-03 23:30:00 -0500,2025-01-03 23:30:00 -0500,,90'
    ]), true);
    const heart = sectionByTitle(result, 'Heart Rate');
    expect(result.period.days).toBe(3);
    expect(heart.data.average).toBe(60);
    expect(heart.summary).toContain('excluded 3 readings');
    expect(heart.coverage).toEqual({ daysWithRows: 2, daysUsed: 1, daysExcluded: 1, daysWithoutRows: 1 });
    expect(sectionByTitle(result, 'Activity').coverage).toBeNull();
    expect(sectionByTitle(result, 'Calories').coverage).toEqual({ active: null, basal: null, pairedDays: 0 });
    expect(sectionByTitle(result, 'Sleep')).not.toHaveProperty('coverage');
    expect(sectionByTitle(result, 'Workouts')).not.toHaveProperty('coverage');
  });

  test('distinguishes measured zero steps from an excluded day and a day without rows', async () => {
    const result = await customReport(dir => quantities(dir, 'StepCount', [
      'Watch,2025-01-01 23:00:00 +0000,2025-01-02 01:00:00 +0000,count,0',
      'Watch,2025-01-03 01:00:00 +0000,2025-01-03 02:00:00 +0000,count,100',
      'Phone,2025-01-03 01:30:00 +0000,2025-01-03 02:30:00 +0000,count,100'
    ]), true);
    const activity = sectionByTitle(result, 'Activity');
    expect(activity.data.averageDailySteps).toBe(0);
    expect(activity.data.totalSteps).toBeNull();
    expect(activity.coverage).toEqual({ daysWithRows: 2, daysUsed: 1, daysExcluded: 1, daysWithoutRows: 1 });
    expect(sectionByTitle(result, 'Heart Rate').coverage).toBeNull();
  });

  test('a present calorie component can have fewer usable days than the other and no pairs', async () => {
    const result = await customReport(dir => {
      quantities(dir, 'ActiveEnergyBurned', [
        'Watch,2025-01-01 01:00:00 +0000,2025-01-01 02:00:00 +0000,kcal,0',
        'Watch,2025-01-02 01:00:00 +0000,2025-01-02 02:00:00 +0000,kcal,100'
      ]);
      quantities(dir, 'BasalEnergyBurned', [
        'Watch,2025-01-02 01:00:00 +0000,2025-01-02 02:00:00 +0000,W,50',
        'Watch,2025-01-03 01:00:00 +0000,2025-01-03 02:00:00 +0000,kcal,60'
      ]);
    }, true);
    const { data, coverage } = sectionByTitle(result, 'Calories');
    expect(data.averageActiveCalories).toBe(50);
    expect(data.averageBasalCalories).toBe(60);
    expect(data.averageTotalCalories).toBeNull();
    expect(coverage).toEqual({
      active: { daysWithRows: 2, daysUsed: 2, daysExcluded: 0, daysWithoutRows: 1 },
      basal: { daysWithRows: 2, daysUsed: 1, daysExcluded: 1, daysWithoutRows: 1 },
      pairedDays: 0
    });
  });

  test('present tables with no rows in range have counts, not null coverage', async () => {
    const result = await customReport(dir => {
      for (const metric of ['HeartRate', 'StepCount', 'BasalEnergyBurned']) {
        quantities(dir, metric, ['Watch,2024-12-31 23:00:00 +0000,2025-01-01 01:00:00 +0000,kcal,50']);
      }
    }, true);
    const empty = { daysWithRows: 0, daysUsed: 0, daysExcluded: 0, daysWithoutRows: 3 };
    for (const title of ['Heart Rate', 'Activity', 'Calories']) {
      expect(sectionByTitle(result, title).data).toEqual({});
    }
    expect(sectionByTitle(result, 'Heart Rate').coverage).toEqual(empty);
    expect(sectionByTitle(result, 'Activity').coverage).toEqual(empty);
    expect(sectionByTitle(result, 'Calories').coverage).toEqual({ active: null, basal: empty, pairedDays: 0 });
  });
});

describe('report quantity totals', () => {
  test('withholds both days of a step overlap but keeps adjacent intervals and a point', async () => {
    const result = await customReport(dir => quantities(dir, 'StepCount', [
      'Watch,2025-01-01 23:00:00 +0000,2025-01-02 01:00:00 +0000,count,800',
      'Phone,2025-01-02 00:30:00 +0000,2025-01-02 02:00:00 +0000,count,700',
      'Phone,2025-01-03 01:00:00 +0000,2025-01-03 02:00:00 +0000,count,100',
      'Watch,2025-01-03 02:00:00 +0000,2025-01-03 03:00:00 +0000,count,200',
      'Phone,2025-01-03 03:00:00 +0000,2025-01-03 03:00:00 +0000,count,50'
    ]));
    const { data, summary } = sectionByTitle(result, 'Activity');
    expect(data.totalSteps).toBeNull();
    expect(data.averageDailySteps).toBe(350);
    expect(Number(data.activeDays)).toBe(1);
    expect(summary).toContain('excluded 2 days');
    expect(result.summary).toContain('overlapping observations');
  });

  test('does not guess totals from duplicate points, incompatible units or missing ends', async () => {
    const result = await customReport(dir => quantities(dir, 'StepCount', [
      'Watch,2025-01-01 01:00:00 +0000,2025-01-01 01:00:00 +0000,count,100',
      'Watch,2025-01-01 01:00:00 +0000,2025-01-01 01:00:00 +0000,count,100',
      'Watch,2025-01-02 01:00:00 +0000,2025-01-02 02:00:00 +0000,count,200',
      'Watch,2025-01-02 02:00:00 +0000,2025-01-02 03:00:00 +0000,km,1',
      'Watch,2025-01-03 01:00:00 +0000,,count,300'
    ]));
    const { data, summary } = sectionByTitle(result, 'Activity');
    expect(data.totalSteps).toBeNull();
    expect(data.averageDailySteps).toBeNull();
    expect(summary).toContain('overlapping');
    expect(summary).toContain('units');
    expect(summary).not.toContain('0 steps');
  });

  test('converts energy before summing, excludes overlap per metric and pairs by date', async () => {
    const result = await customReport(dir => {
      quantities(dir, 'ActiveEnergyBurned', [
        'Watch,2025-01-01 01:00:00 +0000,2025-01-01 02:00:00 +0000,kcal,50',
        'Phone,2025-01-01 02:00:00 +0000,2025-01-01 03:00:00 +0000,kJ,418.4',
        'Watch,2025-01-02 01:00:00 +0000,2025-01-02 03:00:00 +0000,kcal,300',
        'Phone,2025-01-02 02:00:00 +0000,2025-01-02 03:00:00 +0000,kcal,250',
        'Watch,2025-01-03 03:00:00 +0000,2025-01-03 03:00:00 +0000,kcal,0'
      ]);
      quantities(dir, 'BasalEnergyBurned', [
        'Watch,2025-01-01 01:00:00 +0000,2025-01-01 02:00:00 +0000,Cal,1000',
        'Watch,2025-01-01 02:00:00 +0000,2025-01-01 03:00:00 +0000,cal,50000',
        'Watch,2025-01-02 01:00:00 +0000,2025-01-02 03:00:00 +0000,J,627600'
      ]);
    }, true);
    const { data, summary, coverage } = sectionByTitle(result, 'Calories');
    expect(coverage).toEqual({
      active: { daysWithRows: 3, daysUsed: 2, daysExcluded: 1, daysWithoutRows: 0 },
      basal: { daysWithRows: 2, daysUsed: 2, daysExcluded: 0, daysWithoutRows: 1 },
      pairedDays: 1
    });
    expect(data.averageActiveCalories).toBe(75); // 150 and a genuine zero
    expect(data.averageBasalCalories).toBe(600); // 1050 and 150
    expect(data.averageTotalCalories).toBe(1200); // only day 1 has both
    expect(summary).toContain('overlapping');
    expect(summary).toContain('combined 1200 kcal/day');
  });

  test('does not turn missing energy into zero or report a partial daily value', async () => {
    const result = await customReport(dir => quantities(dir, 'ActiveEnergyBurned', [
      'Watch,2025-01-01 01:00:00 +0000,2025-01-01 02:00:00 +0000,kcal,50',
      'Watch,2025-01-01 02:00:00 +0000,2025-01-01 03:00:00 +0000,W,100',
      'Watch,2025-01-02 01:00:00 +0000,2025-01-02 02:00:00 +0000,,150',
      'Watch,2025-01-03 01:00:00 +0000,2025-01-03 02:00:00 +0000,Cal,300'
    ]), true);
    const { data, summary, coverage } = sectionByTitle(result, 'Calories');
    expect(coverage).toEqual({
      active: { daysWithRows: 3, daysUsed: 1, daysExcluded: 2, daysWithoutRows: 0 },
      basal: null,
      pairedDays: 0
    });
    expect(data.averageActiveCalories).toBe(300);
    expect(data.averageBasalCalories).toBeNull();
    expect(data.averageTotalCalories).toBeNull();
    expect(summary).toContain('combined unavailable');
    expect(summary).toContain('units');
  });

  test('discloses equal weighting of heart rate samples, including possible duplicates', async () => {
    const result = await customReport(dir => quantities(dir, 'HeartRate', [
      'Watch,2025-01-01 01:00:00 +0000,2025-01-01 01:00:00 +0000,bpm,120',
      'Watch,2025-01-01 01:00:00 +0000,2025-01-01 01:00:00 +0000,bpm,120',
      'Watch,2025-01-01 02:00:00 +0000,2025-01-01 02:00:00 +0000,bpm,60'
    ]));
    const { data, summary } = sectionByTitle(result, 'Heart Rate');
    expect(data.average).toBe(100);
    expect(Number(data.totalReadings)).toBe(3);
    expect(summary).toContain('equally');
    expect(result.summary).toContain('possible duplicates');
  });

  test('excludes negative measurements but includes reported zeroes', async () => {
    const result = await customReport(dir => {
      for (const [metric, unit] of [['StepCount', 'count'], ['ActiveEnergyBurned', 'kcal'], ['HeartRate', 'bpm']]) {
        quantities(dir, metric, [
          `Watch,2025-01-01 01:00:00 +0000,2025-01-01 02:00:00 +0000,${unit},-100`,
          `Watch,2025-01-02 01:00:00 +0000,2025-01-02 02:00:00 +0000,${unit},0`
        ]);
      }
    });
    const steps = sectionByTitle(result, 'Activity');
    expect(steps.data.averageDailySteps).toBe(0);
    expect(steps.data.totalSteps).toBeNull();
    expect(steps.summary).toContain('excluded 1 day');
    const energy = sectionByTitle(result, 'Calories');
    expect(energy.data.averageActiveCalories).toBe(0);
    expect(energy.summary).toContain('excluded daily values: 1 active');
    const heart = sectionByTitle(result, 'Heart Rate');
    expect(heart.data.average).toBe(0);
    expect(heart.summary).toContain('excluded 1 reading');
  });

  test('does not check overlaps with rows starting before the selected range', async () => {
    const result = await customReport(dir => quantities(dir, 'StepCount', [
      'Watch,2024-12-31 23:30:00 +0000,2025-01-01 00:30:00 +0000,count,800',
      'Phone,2025-01-01 00:01:00 +0000,2025-01-01 00:15:00 +0000,count,300'
    ]));
    expect(sectionByTitle(result, 'Activity').data.totalSteps).toBe(300);
  });

  test('normalizes heart rate and counts only supported readings and their days', async () => {
    const result = await customReport(dir => quantities(dir, 'HeartRate', [
      'Watch,2025-01-01 01:00:00 +0000,2025-01-01 01:00:00 +0000,count/min,60',
      'Watch,2025-01-01 02:00:00 +0000,2025-01-01 02:00:00 +0000,count/s,1.5',
      'Watch,2025-01-01 03:00:00 +0000,2025-01-01 03:00:00 +0000,bpm,75',
      'Watch,2025-01-02 01:00:00 +0000,2025-01-02 01:00:00 +0000,count,150',
      'Watch,2025-01-02 02:00:00 +0000,2025-01-02 02:00:00 +0000,,200',
      'Watch,2025-01-02 03:00:00 +0000,2025-01-02 03:00:00 +0000,bpm,unknown'
    ]));
    const { data, summary } = sectionByTitle(result, 'Heart Rate');
    expect(data.average).toBe(75);
    expect(data.minimum).toBe(60);
    expect(data.maximum).toBe(90);
    expect(Number(data.daysWithData)).toBe(1);
    expect(Number(data.totalReadings)).toBe(3);
    expect(summary).toContain('excluded 3 readings');
  });

  test('does not assume bpm without a unit column', async () => {
    const result = await customReport(dir => writeCsv(dir, 'HKQuantityTypeIdentifierHeartRate.csv',
      'startDate,value', ['2025-01-01 01:00:00 +0000,60']));
    const { data, summary } = sectionByTitle(result, 'Heart Rate');
    expect(data.average).toBeNull();
    expect(summary).toContain('unavailable');
    expect(summary).not.toContain('bpm');
  });
});

describe('report workout totals', () => {
  test('adds adjacent workouts after converting inline and explicit energy units', async () => {
    const result = await customReport(dir => {
      writeCsv(dir, 'HKWorkoutActivityTypeRunning.csv', WORKOUT_HEADER, [
        'Running,Watch,1,2025-01-01 01:00:00 +0000,2025-01-01 02:00:00 +0000,60,50 Cal,1',
        'Running,Watch,1,2025-01-01 02:00:00 +0000,2025-01-01 03:00:00 +0000,60,418.4 kJ,1'
      ]);
      writeCsv(dir, 'HKWorkoutActivityTypeCycling.csv', `${WORKOUT_HEADER},totalEnergyBurnedUnit`, [
        'Cycling,Watch,1,2025-01-01 03:00:00 +0000,2025-01-01 04:00:00 +0000,60,150,1,kcal'
      ]);
    });
    const { data } = sectionByTitle(result, 'Workouts');
    expect(Number(data.totalWorkouts)).toBe(3);
    expect(Number(data.workoutTypes)).toBe(2);
    expect(data.totalHours).toBe(3);
    expect(data.totalCalories).toBe(300);
    expect(data.distinctHours).toBeUndefined();
  });

  test('distinguishes recorded and distinct time even when all overlapping units are known', async () => {
    const result = await customReport(dir => writeCsv(dir, 'HKWorkoutActivityType.csv', WORKOUT_HEADER, [
      'Running,Watch,1,2025-01-01 01:00:00 +0000,2025-01-01 05:00:00 +0000,1,150 kcal,1',
      'Running,Phone,1,2025-01-01 02:00:00 +0000,2025-01-01 03:00:00 +0000,1,50 kcal,1',
      'Running,Phone,1,2025-01-01 04:00:00 +0000,2025-01-01 06:00:00 +0000,1,100 kcal,1'
    ]));
    const { data, summary } = sectionByTitle(result, 'Workouts');
    expect(data.totalHours).toBe(7);
    expect(data.distinctHours).toBe(5);
    expect(data.totalCalories).toBeNull();
    expect(summary).toContain('recorded hours');
    expect(summary).toContain('calories withheld');
  });

  test.each(['-100 kcal,1,', '400,1,', '400 W,1,', '400 kcal,1,kJ', '400 kcal extra,1,', ',1,kcal'])(
    'does not sum partial or ambiguous workout energy: %s', async fields => {
      const result = await customReport(dir => writeCsv(dir, 'HKWorkoutActivityType.csv',
        `${WORKOUT_HEADER},totalEnergyBurnedUnit`, [
          'Walking,Phone,1,2025-01-01 01:00:00 +0000,2025-01-01 02:00:00 +0000,1,100,1,kcal',
          `Running,Watch,1,2025-01-01 02:00:00 +0000,2025-01-01 03:00:00 +0000,1,${fields}`
        ]));
      const { data, summary } = sectionByTitle(result, 'Workouts');
      expect(data.totalHours).toBe(2);
      expect(data.totalCalories).toBeNull();
      expect(summary).toContain('units');
    }
  );
});
