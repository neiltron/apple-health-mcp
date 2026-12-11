import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runFormatConformance, type ConformanceExpectations } from '../../test-helpers/conformance';
import { writeHealthSaveCsv, type HealthSaveRow } from '../../test-helpers/healthsave-fixtures';
import { HealthSaveCsvImporter } from './importer';

const VALID_ROWS = 6;
const OLD_ROW_YEAR = 2009;
const WORKOUT_SECONDS = 45 * 60;

function heartRate(date: string, value: string): HealthSaveRow {
  return { date, metric: 'heart_rate', value, unit: 'count/min', source: 'Apple Watch' };
}

function writeFixtures(dir: string): ConformanceExpectations {
  const rows: HealthSaveRow[] = [];
  for (let i = 0; i < VALID_ROWS - 1; i++) {
    rows.push(heartRate(`2020-06-0${i + 1}T10:00:00Z`, `${60 + i}.0`));
  }
  // The decades-old row proves there is no date window.
  rows.push(heartRate(`${OLD_ROW_YEAR}-03-15T08:00:00Z`, '55.0'));
  // Non-numeric value: loads with numeric NULL, text preserved.
  rows.push(heartRate('2020-06-20T10:00:00Z', 'not-a-number'));
  // Unparseable Date: excluded.
  rows.push(heartRate('never oclock', '70.0'));
  // Empty value: excluded.
  rows.push(heartRate('2020-06-20T10:00:00Z', ''));

  rows.push(
    { date: '2020-06-01T00:30:00+02:00', metric: 'sleep_core', value: '4.0', unit: 'hours', source: 'Apple Watch' },
    { date: '2020-06-02T17:00:00Z', metric: 'workout_duration', value: '45.0', unit: 'min', source: 'Apple Watch (Running)' },
    { date: '2020-06-02T17:00:00Z', metric: 'workout_calories', value: '400.0', unit: 'kcal', source: 'Apple Watch (Running)' },
    // Every row of this metric has an unparseable Date, so nothing survives the load.
    { date: 'not-a-date', metric: 'step_count', value: '7000.0', unit: 'count', source: 'Total (deduplicated)' }
  );
  writeHealthSaveCsv(dir, 'healthsave_export_20200701_120000.csv', rows);

  // Invalid UTF-8 makes DuckDB refuse the file, so this load must fail.
  writeFileSync(
    join(dir, 'healthsave_export_20200702_120000.csv'),
    Buffer.concat([
      Buffer.from('Date,Metric,Value,Unit,Source\n2020-06-01T10:00:00Z,body_mass,80.0,kg,Scale '),
      Buffer.from([0xff, 0xfe, 0x0a])
    ])
  );

  return {
    quantityTable: 'hkquantitytypeidentifierheartrate',
    validRows: VALID_ROWS,
    oldRowYear: OLD_ROW_YEAR,
    nonNumericValueText: 'not-a-number',
    hasEndDateRow: false,
    categoryTable: 'hkcategorytypeidentifiersleepanalysis',
    categoryLabel: 'HKCategoryValueSleepAnalysisAsleepCore',
    workoutTable: 'hkworkoutactivitytype',
    workoutColumn: 'totalEnergyBurned',
    workoutDurationSeconds: WORKOUT_SECONDS,
    emptyTable: 'hkquantitytypeidentifierstepcount',
    brokenTable: 'hkquantitytypeidentifierbodymass'
  };
}

runFormatConformance(new HealthSaveCsvImporter(), writeFixtures);
