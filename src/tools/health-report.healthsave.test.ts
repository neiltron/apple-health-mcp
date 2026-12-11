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
import { daysAgo } from '../test-helpers/csv-fixtures';
import {
  formatStamp,
  writeHealthSaveCsv,
  type HealthSaveRow
} from '../test-helpers/healthsave-fixtures';

const TOTAL = 'Total (deduplicated)';
const DAYS = 3;

function dayAt(days: number, hours: number): string {
  const date = daysAgo(days);
  date.setUTCHours(hours, 0, 0, 0);
  return formatStamp(date);
}

function writeFixtures(dir: string): void {
  const rows: HealthSaveRow[] = [];
  for (let day = 1; day <= DAYS; day++) {
    const midnight = dayAt(day, 0);
    // 10000 steps in total, also listed per source: the report must not add them up.
    rows.push(
      { date: midnight, metric: 'step_count', value: '10000.0', unit: 'count', source: TOTAL },
      { date: midnight, metric: 'step_count', value: '7000.0', unit: 'count', source: 'iPhone' },
      { date: midnight, metric: 'step_count', value: '3000.0', unit: 'count', source: 'Apple Watch' },
      { date: midnight, metric: 'sleep_core', value: '4.0', unit: 'hours', source: 'Apple Watch' },
      { date: dayAt(day, 12), metric: 'workout_duration', value: '30.0', unit: 'min', source: 'Apple Watch (Running)' },
      { date: dayAt(day, 12), metric: 'workout_calories', value: '250.0', unit: 'kcal', source: 'Apple Watch (Running)' },
      { date: dayAt(day, 6), metric: 'heart_rate', value: '60.0', unit: 'count/min', source: 'Apple Watch' }
    );
    // The app's own nightly summary of the same sleep.
    rows.push({ date: midnight, metric: 'sleep_total', value: '4.0', unit: 'hours', source: 'HealthKit (deduplicated)' });
  }
  writeHealthSaveCsv(dir, 'healthsave_export_20260304_101500.csv', rows);
}

describe('health_report on a HealthSave CSV export', () => {
  let dataDir: string;
  let db: HealthDataDB;
  let tool: HealthReportTool;

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'healthsave-report-'));
    writeFixtures(dataDir);
    db = new HealthDataDB({ dataDir, maxMemoryMB: 256 });
    await db.initialize();
    const catalog = new FileCatalog(dataDir, defaultRegistry());
    await catalog.initialize();
    tool = new HealthReportTool(db, new QueryCache(10), catalog, new TableLoader(db, catalog));
  });

  afterAll(async () => {
    await db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  test('sections count each day once and each sleep segment once', async () => {
    const report = await tool.execute({ report_type: 'weekly' });
    const section = (title: string) => report.sections.find((s: any) => s.title === title).data;
    const activity = section('Activity');
    const sleep = section('Sleep');
    const workouts = section('Workouts');

    expect(Number(activity.averageDailySteps)).toBe(10000);
    expect(Number(activity.totalSteps)).toBe(10000 * DAYS);
    expect(Number(sleep.averageHours)).toBe(4);
    expect(Number(sleep.nightsTracked)).toBe(DAYS);
    expect(Number(workouts.totalWorkouts)).toBe(DAYS);
    expect(Number(workouts.totalHours)).toBe(1.5);
    expect(Number(workouts.totalCalories)).toBe(250 * DAYS);
    expect(Number(section('Heart Rate').average)).toBe(60);
  });
});
