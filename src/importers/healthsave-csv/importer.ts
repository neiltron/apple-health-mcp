import { createReadStream } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { HealthDataDB } from '../../db/database';
import { escapeSqlLiteral } from '../../utils';
import type { DetectedTable, DetectionResult, FormatImporter } from '../types';
import {
  MEDICATION_TABLE,
  QUANTITY_TABLES,
  SLEEP_STAGE_LABELS,
  SLEEP_TABLE,
  UNMAPPED_PREFIX,
  WORKOUT_CALORIES,
  WORKOUT_DISTANCE,
  WORKOUT_DURATION,
  WORKOUT_ELEVATION_GAIN,
  WORKOUT_TABLE,
  WORKOUT_TYPE_NAMES,
  classifyMetric
} from './metrics';

// HealthSave's CSV starts with this header, with no `sep=` line. Columns were
// only ever appended, so exports from older app versions carry just these five
// and newer ones add the day, clock, time zone and medication columns.
const HEADER_PREFIX = 'Date,Metric,Value,Unit,Source';

// For cumulative metrics (steps, energy, nutrition) HealthSave writes one
// deduplicated total per day and, when several sources contributed, one more
// row per source for the same day. The per-source rows are a breakdown of the
// total, not extra samples, so loading both would double count.
const DAY_TOTAL_SOURCE = 'Total (deduplicated)';

const SLEEP_LABEL_PREFIX = 'HKCategoryValueSleepAnalysis';

interface FileMetrics {
  signature: string;
  metrics: Set<string>;
}

export class HealthSaveCsvImporter implements FormatImporter {
  readonly id = 'healthsave-csv';
  readonly displayName = 'HealthSave CSV';

  // Detection has to read every row's metric name because one file holds many
  // metrics. Remember the result per file version so repeated catalog scans of
  // a large export do not re-read it.
  private scanned = new Map<string, FileMetrics>();

  async detect(dataDir: string): Promise<DetectionResult> {
    const files = await readdir(dataDir);
    const tables: DetectedTable[] = [];
    let claimed = false;

    for (const file of files) {
      if (!file.toLowerCase().endsWith('.csv')) {
        continue;
      }
      const path = join(dataDir, file);
      // Claim by header, not by name: the app names exports
      // healthsave_export_<timestamp>.csv but people rename files. A Simple
      // Health Export file starts with `sep=,` and never matches.
      if (!(await this.hasHealthSaveHeader(path))) {
        continue;
      }
      claimed = true;

      const seen = new Set<string>();
      for (const metric of await this.metricsIn(path)) {
        const table = classifyMetric(metric);
        if (!table || seen.has(table.tableName)) {
          continue;
        }
        seen.add(table.tableName);
        tables.push({ ...table, path });
      }
    }

    return { claimed, tables };
  }

  async load(db: HealthDataDB, table: DetectedTable): Promise<number> {
    const name = table.tableName;
    await db.run(`DROP TABLE IF EXISTS ${name}`);
    await db.run(`CREATE TABLE ${name} AS ${this.selectFor(name, table.path)}`);
    await db.run(`CREATE INDEX IF NOT EXISTS idx_${name}_startdate ON ${name}(startDate)`);

    const countResult = await db.execute(`SELECT COUNT(*) as count FROM ${name}`);
    return Number(countResult[0]?.count ?? 0);
  }

  private async hasHealthSaveHeader(path: string): Promise<boolean> {
    const handle = await open(path, 'r');
    try {
      const buffer = Buffer.alloc(HEADER_PREFIX.length + 3);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return buffer
        .toString('utf8', 0, bytesRead)
        .replace(/^﻿/, '')
        .startsWith(HEADER_PREFIX);
    } finally {
      await handle.close();
    }
  }

  private async metricsIn(path: string): Promise<Set<string>> {
    const info = await stat(path);
    const signature = `${info.size}:${info.mtimeMs}`;
    const cached = this.scanned.get(path);
    if (cached?.signature === signature) {
      return cached.metrics;
    }

    // The metric is the second field. Fields before it are an ISO timestamp, so
    // the first two commas bound it without a CSV parser. A line inside a
    // multi-line quoted medication name yields a junk "metric"; classifyMetric
    // rejects anything that is not a plain name.
    const metrics = new Set<string>();
    const lines = createInterface({
      input: createReadStream(path, { encoding: 'utf8' }),
      crlfDelay: Infinity
    });
    let isHeader = true;
    for await (const line of lines) {
      if (isHeader) {
        isHeader = false;
        continue;
      }
      const start = line.indexOf(',');
      const end = line.indexOf(',', start + 1);
      if (start >= 0 && end > start) {
        metrics.add(line.slice(start + 1, end));
      }
    }

    this.scanned.set(path, { signature, metrics });
    return metrics;
  }

  // Every column is read as text under fixed names, so an export from an older
  // app version (five columns) loads the same way as a current one. Parse
  // errors are not skipped: a file with a broken quote or bad UTF-8 fails the
  // load rather than loading with silently missing rows.
  private csvSource(filePath: string): string {
    const columns = [
      'date', 'metric', 'value', 'unit', 'source', 'day', 'clock', 'time_zone',
      'medication_name', 'medication_status', 'dose_quantity',
      'scheduled_dose_quantity', 'medication_unit', 'scheduled_date',
      'medication_concept_id'
    ];
    return `read_csv('${escapeSqlLiteral(filePath)}',
        header = true,
        delim = ',',
        quote = '"',
        escape = '"',
        auto_detect = false,
        all_varchar = true,
        null_padding = true,
        columns = {${columns.map((column) => `'${column}': 'VARCHAR'`).join(', ')}}
      )`;
  }

  // HealthSave writes the clock in the row's own zone and the UTC offset after
  // it. Like the Simple Health Export importer, keep the wall-clock reading and
  // drop the offset so day grouping follows the local calendar day.
  private timestamp(column: string): string {
    return `TRY_CAST(SUBSTR(${column}, 1, 19) AS TIMESTAMP)`;
  }

  private selectFor(tableName: string, path: string): string {
    const source = this.csvSource(path);
    if (tableName === SLEEP_TABLE) {
      return this.sleepSelect(source);
    }
    if (tableName === WORKOUT_TABLE) {
      return this.workoutSelect(source);
    }
    if (tableName === MEDICATION_TABLE) {
      return this.sampleSelect(source, 'starts_with(metric, \'medication_\')', 'metric', `,
        medication_name AS medicationName,
        medication_status AS medicationStatus,
        TRY_CAST(dose_quantity AS DOUBLE) AS doseQuantity,
        TRY_CAST(scheduled_dose_quantity AS DOUBLE) AS scheduledDoseQuantity,
        medication_unit AS medicationUnit,
        ${this.timestamp('scheduled_date')} AS scheduledDate,
        medication_concept_id AS medicationConceptId`);
    }

    const quantity = QUANTITY_TABLES.get(tableName);
    if (quantity) {
      return this.sampleSelect(
        source,
        `metric = '${quantity.metric}'`,
        `'${quantity.identifier}'`
      );
    }
    const metric = tableName.slice(UNMAPPED_PREFIX.length);
    return this.sampleSelect(source, `metric = '${escapeSqlLiteral(metric)}'`, 'metric');
  }

  // One row per exported reading. HealthSave records only a start time, so
  // endDate equals startDate; a daily total row stands for its whole day.
  // A non-numeric value keeps its text in valueText, as in the other importer;
  // an empty value drops the row.
  private sampleSelect(
    source: string,
    metricFilter: string,
    typeExpr: string,
    extraColumns = ''
  ): string {
    return `
      SELECT
        ${typeExpr} AS type,
        source AS sourceName,
        started AS startDate,
        started AS endDate,
        unit,
        TRY_CAST(value AS DOUBLE) AS value,
        value AS valueText${extraColumns}
      FROM (
        SELECT
          *,
          ${this.timestamp('date')} AS started,
          BOOL_OR(COALESCE(source = '${DAY_TOTAL_SOURCE}', false))
            OVER (PARTITION BY metric, SUBSTR(date, 1, 10)) AS day_has_total
        FROM ${source}
        WHERE ${metricFilter}
      )
      WHERE started IS NOT NULL
        AND value IS NOT NULL
        AND (NOT day_has_total OR source = '${DAY_TOTAL_SOURCE}')`;
  }

  // Sleep rows hold the segment's length in hours, not an end time. Derive
  // endDate from it so duration and overlap queries work on timestamps. The
  // app rounds hours to two decimals, so an end can be off by up to 18 seconds.
  private sleepSelect(source: string): string {
    const labels = [...SLEEP_STAGE_LABELS]
      .map(([metric, label]) => `WHEN '${metric}' THEN '${SLEEP_LABEL_PREFIX}${label}'`)
      .join(' ');
    const stages = [...SLEEP_STAGE_LABELS.keys()].map((metric) => `'${metric}'`).join(', ');
    return `
      SELECT
        'HKCategoryTypeIdentifierSleepAnalysis' AS type,
        source AS sourceName,
        started AS startDate,
        started + to_seconds(CAST(ROUND(hours * 3600) AS BIGINT)) AS endDate,
        CAST(NULL AS DOUBLE) AS value,
        CASE metric ${labels} END AS valueText
      FROM (
        SELECT
          *,
          ${this.timestamp('date')} AS started,
          TRY_CAST(value AS DOUBLE) AS hours
        FROM ${source}
        WHERE metric IN (${stages})
      )
      WHERE started IS NOT NULL AND hours > 0`;
  }

  // HealthSave splits one workout into up to four rows (duration, calories,
  // distance, elevation gain) sharing a start time and a source written as
  // "<source> (<Type>)". Join them back into one row per workout.
  private workoutSelect(source: string): string {
    const typeNames = [...WORKOUT_TYPE_NAMES]
      .map(([short, full]) => `WHEN '${short}' THEN '${full}'`)
      .join(' ');
    const pick = (metric: string) =>
      `MAX(CASE WHEN metric = '${metric}' THEN TRY_CAST(value AS DOUBLE) END)`;
    return `
      SELECT
        'HKWorkoutActivityType' || CASE type_name ${typeNames} ELSE type_name END AS type,
        source_name AS sourceName,
        started AS startDate,
        started + to_seconds(CAST(ROUND(minutes * 60) AS BIGINT)) AS endDate,
        energy AS totalEnergyBurned,
        distance AS totalDistance,
        elevation AS totalElevationGain
      FROM (
        SELECT
          COALESCE(NULLIF(regexp_extract(source, '^(.*) \\(([^()]*)\\)$', 2), ''), 'Other') AS type_name,
          COALESCE(NULLIF(regexp_extract(source, '^(.*) \\(([^()]*)\\)$', 1), ''), source) AS source_name,
          ${this.timestamp('date')} AS started,
          ${pick(WORKOUT_DURATION)} AS minutes,
          ${pick(WORKOUT_CALORIES)} AS energy,
          ${pick(WORKOUT_DISTANCE)} AS distance,
          ${pick(WORKOUT_ELEVATION_GAIN)} AS elevation
        FROM ${source}
        WHERE starts_with(metric, 'workout_')
        GROUP BY date, source
      )
      WHERE started IS NOT NULL AND minutes IS NOT NULL`;
  }
}
