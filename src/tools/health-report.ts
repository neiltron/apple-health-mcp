import type { HealthDataDB } from '../db/database';
import type { QueryCache } from '../core/cache';
import type { FileCatalog } from '../db/catalog';
import type { TableLoader } from '../db/loader';
import type { HealthReportArgs } from '../types';
import {
  BEATS_PER_MINUTE, DAILY_TOTALS, HAS_OVERLAP, KILOCALORIES, WORKOUT_ENERGY
} from './report-measurements';

function counted(count: bigint, label: string): string {
  return `${count} ${label}${Number(count) === 1 ? '' : 's'}`;
}

function exclusionReason(overlap: boolean, invalid: boolean): string {
  const reasons = [];
  if (overlap) reasons.push('overlapping observations');
  if (invalid) reasons.push('invalid values, intervals or unsupported/missing units');
  return reasons.join('; ');
}

interface ReportSection {
  title: string;
  data: any;
  summary: string;
}

interface DateRange {
  start: string;
  end: string;
}

const DEFAULT_METRICS = ['heart_rate', 'activity', 'sleep', 'workouts', 'calories'];

export class HealthReportTool {
  private db: HealthDataDB;
  private cache: QueryCache;
  private catalog: FileCatalog;
  private loader: TableLoader;

  constructor(db: HealthDataDB, cache: QueryCache, catalog: FileCatalog, loader: TableLoader) {
    this.db = db;
    this.cache = cache;
    this.catalog = catalog;
    this.loader = loader;
  }

  async execute(args: HealthReportArgs): Promise<any> {
    const { report_type, start_date, end_date, include_metrics } = args;

    // Determine date range
    const dateRange = this.getDateRange(report_type, start_date, end_date);

    // Determine which metrics to include
    const metrics = include_metrics ?? DEFAULT_METRICS;

    // Generate report sections
    const sections: ReportSection[] = [];

    // A load or query failure stops the report so the MCP server returns a tool
    // error. Absent metrics are reported as missing sections, not as failures.
    for (const metric of metrics) {
      const section = await this.generateSection(metric, dateRange);
      if (section) sections.push(section);
    }

    // Create final report
    return {
      title: this.getReportTitle(report_type, dateRange),
      period: {
        start: dateRange.start,
        end: dateRange.end,
        days: this.daysBetween(dateRange.start, dateRange.end)
      },
      generatedAt: new Date().toISOString(),
      sections,
      summary: sections.map(s => s.summary).join('. ')
    };
  }

  private getDateRange(
    type: 'weekly' | 'monthly' | 'custom',
    startDate?: string,
    endDate?: string
  ): DateRange {
    const now = new Date();

    if (type === 'custom') {
      if (!startDate || !endDate) {
        throw new Error('Start and end dates required for custom reports');
      }
      return { start: startDate, end: endDate };
    }

    const days = type === 'weekly' ? 7 : 30;
    const start = new Date(now);
    const end = new Date(now);
    start.setDate(now.getDate() - days);
    end.setDate(now.getDate() - 1);
    return {
      start: start.toISOString().split('T')[0],
      end: end.toISOString().split('T')[0]
    };
  }

  // Tables load on demand, so a report on a cold server has to load what it
  // needs before querying. A table the export does not contain is an absent
  // metric, but a load failure is a real error and stops the report.
  private async ensureTables(tableNames: string[]): Promise<string[]> {
    const loaded: string[] = [];

    for (const tableName of tableNames) {
      if (!this.catalog.getEntry(tableName)) continue;

      await this.loader.ensureTableLoaded(tableName);
      loaded.push(tableName);
    }

    return loaded;
  }

  private missingSection(title: string, metricLabel: string): ReportSection {
    return {
      title,
      data: {},
      summary: `No ${metricLabel} data available`
    };
  }

  private async runQuery(query: string): Promise<any[]> {
    const result = await this.cache.getOrExecute(
      query,
      async () => {
        const rows = await this.db.execute(query);
        return {
          columns: Object.keys(rows[0] || {}),
          rows: rows.map(row => Object.values(row)),
          rowCount: rows.length,
          executionTime: 0
        };
      },
      this.loader
    );

    return result.rows[0] || [];
  }

  private async generateSection(
    metric: string,
    dateRange: DateRange
  ): Promise<ReportSection | null> {
    switch (metric) {
      case 'heart_rate':
        return await this.generateHeartRateSection(dateRange);
      case 'activity':
        return await this.generateActivitySection(dateRange);
      case 'sleep':
        return await this.generateSleepSection(dateRange);
      case 'workouts':
        return await this.generateWorkoutSection(dateRange);
      case 'calories':
        return await this.generateCaloriesSection(dateRange);
      default:
        return null;
    }
  }

  private async columnsFor(table: string): Promise<Set<string>> {
    const columns = await this.db.execute(`
      SELECT column_name FROM information_schema.columns WHERE table_name = '${table}'
    `);
    return new Set(columns.map(col => String(col.column_name).toLowerCase()));
  }

  private async quantities(table: string, range: DateRange): Promise<string> {
    const columns = await this.columnsFor(table);
    return `SELECT startDate, ${columns.has('enddate') ? 'endDate' : 'NULL::TIMESTAMP'} AS endDate,
        CASE WHEN value >= 0 THEN value END AS amount,
        ${columns.has('unit') ? 'TRIM(unit::VARCHAR)' : 'NULL::VARCHAR'} AS measurement_unit
      FROM ${table}
      WHERE DATE(startDate) BETWEEN '${range.start}' AND '${range.end}'`;
  }

  private async generateHeartRateSection(dateRange: DateRange): Promise<ReportSection> {
    const [table] = await this.ensureTables(['hkquantitytypeidentifierheartrate']);
    if (!table) return this.missingSection('Heart Rate', 'heart rate');

    const query = `
      WITH readings AS (
        SELECT startDate, ${BEATS_PER_MINUTE} AS bpm
        FROM (${await this.quantities(table, dateRange)})
      )
      SELECT
        ROUND(AVG(bpm) FILTER (WHERE isfinite(bpm)), 1) AS avg_hr,
        ROUND(MIN(bpm) FILTER (WHERE isfinite(bpm)), 1) AS min_hr,
        ROUND(MAX(bpm) FILTER (WHERE isfinite(bpm)), 1) AS max_hr,
        COUNT(*) FILTER (WHERE isfinite(bpm)) AS total_readings,
        COUNT(DISTINCT DATE(startDate)) FILTER (WHERE isfinite(bpm)) AS days_with_data,
        COUNT(*) - total_readings AS excluded
      FROM readings
    `;
    const [avgHr, minHr, maxHr, readings, days, excluded] = await this.runQuery(query);
    if (!readings && !excluded) return this.missingSection('Heart Rate', 'heart rate');

    // Matching local timestamps and source labels do not identify a sample.
    // Avoid guessing which readings to discard and state the weighting.
    const summary = readings
      ? `Average heart rate: ${avgHr} bpm (${minHr}-${maxHr} bpm) across ${counted(days, 'day')}; ` +
        'valid readings count equally, including possible duplicates'
      : 'Heart rate unavailable';
    return {
      title: 'Heart Rate',
      data: {
        average: avgHr,
        minimum: minHr,
        maximum: maxHr,
        totalReadings: readings,
        daysWithData: days
      },
      summary: summary + (excluded ? `; excluded ${counted(excluded, 'reading')} with invalid values or unsupported/missing units` : '')
    };
  }

  private async generateActivitySection(dateRange: DateRange): Promise<ReportSection> {
    const [table] = await this.ensureTables(['hkquantitytypeidentifierstepcount']);
    if (!table) return this.missingSection('Activity', 'activity');

    const query = `
      WITH observations AS (
        SELECT 'steps' AS metric, startDate, endDate,
          CASE WHEN measurement_unit = 'count' THEN amount END AS reading
        FROM (${await this.quantities(table, dateRange)})
      )
      SELECT
        ROUND(AVG(total), 0) AS avg_daily_steps,
        CASE WHEN COUNT(total) = COUNT(*) THEN ROUND(SUM(total), 0) END AS total_steps,
        COUNT(total) AS active_days,
        COUNT(*) - active_days AS excluded,
        BOOL_OR(has_overlap), BOOL_OR(invalid)
      FROM (${DAILY_TOTALS})
    `;
    const [avgSteps, totalSteps, activeDays, excluded, overlap, invalid] = await this.runQuery(query);
    if (!activeDays && !excluded) return this.missingSection('Activity', 'activity');

    const average = activeDays
      ? `Average ${Number(avgSteps).toLocaleString()} steps/day across ${counted(activeDays, 'day')}`
      : 'Step average unavailable';
    return {
      title: 'Activity',
      data: { averageDailySteps: avgSteps, totalSteps, activeDays },
      summary: excluded
        ? `${average}; total withheld; excluded ${counted(excluded, 'day')} (${exclusionReason(overlap, invalid)})`
        : `${average} (${Number(totalSteps).toLocaleString()} total)`
    };
  }

  private async generateSleepSection(dateRange: DateRange): Promise<ReportSection> {
    const [table] = await this.ensureTables(['hkcategorytypeidentifiersleepanalysis']);
    if (!table) return this.missingSection('Sleep', 'sleep');
    const columns = await this.columnsFor(table);

    // A nested stage may end before the next one starts, while an earlier
    // record still covers both. Compare against *all* prior ends, not LAG.
    // Touching intervals stay separate, preserving the start-date convention.
    const query = `
      WITH samples AS (
        SELECT startDate, ${columns.has('enddate') ? 'endDate' : 'NULL::TIMESTAMP'} AS endDate
        FROM ${table}
        WHERE LOWER(valueText) LIKE '%asleep%'
          AND DATE(startDate) BETWEEN '${dateRange.start}' AND '${dateRange.end}'
      ), asleep AS (
        SELECT startDate, endDate,
          MAX(endDate) OVER (
            ORDER BY startDate ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
          ) AS prior_end
        FROM samples WHERE endDate > startDate
      ), grouped AS (
        SELECT endDate,
          MAX(startDate) FILTER (WHERE prior_end IS NULL OR startDate >= prior_end)
            OVER (ORDER BY startDate) AS sleep_start
        FROM asleep
      ), intervals AS (
        SELECT sleep_start, MAX(endDate) AS sleep_end
        FROM grouped GROUP BY sleep_start
      ), nights AS (
        SELECT DATE(sleep_start) AS night,
          SUM(DATE_DIFF('second', sleep_start, sleep_end)) / 3600.0 AS total_hours
        FROM intervals GROUP BY night
      )
      SELECT
        ROUND(AVG(total_hours), 1) as avg_sleep_hours,
        ROUND(MIN(total_hours), 1) as min_sleep_hours,
        ROUND(MAX(total_hours), 1) as max_sleep_hours,
        COUNT(*) AS nights_tracked,
        (SELECT COUNT(*) FROM samples WHERE endDate IS NULL OR endDate <= startDate) AS excluded
      FROM nights
    `;

    const [avgSleep, minSleep, maxSleep, nights, excluded] = await this.runQuery(query);
    if (!nights && !excluded) return this.missingSection('Sleep', 'sleep');
    const summary = nights
      ? `Average ${avgSleep} hours/night across ${counted(nights, 'night')}`
      : 'Sleep duration unavailable';

    return {
      title: 'Sleep',
      data: {
        averageHours: avgSleep,
        minimumHours: minSleep,
        maximumHours: maxSleep,
        nightsTracked: nights
      },
      summary: excluded
        ? `${summary}; excluded ${counted(excluded, 'asleep interval')} with missing or nonpositive duration`
        : summary
    };
  }

  private async generateWorkoutSection(dateRange: DateRange): Promise<ReportSection> {
    // Workouts may be exported as one table or as one table per activity type.
    const tables = await this.ensureTables(this.catalog.getTablesByKind('workout'));
    if (tables.length === 0) {
      return this.missingSection('Workouts', 'workouts');
    }

    const selects: string[] = [];
    for (const table of tables) {
      const columnNames = await this.columnsFor(table);
      let typeExpr = `'${table}'`;
      if (columnNames.has('type')) {
        typeExpr = `COALESCE(type, ${typeExpr})`;
      }
      if (columnNames.has('activitytype')) {
        typeExpr = `COALESCE(activityType, ${typeExpr})`;
      }
      const energy = columnNames.has('totalenergyburned') ? 'TRIM(totalEnergyBurned::VARCHAR)' : 'NULL::VARCHAR';
      const unit = columnNames.has('totalenergyburnedunit')
        ? "NULLIF(TRIM(totalEnergyBurnedUnit::VARCHAR), '')"
        : 'NULL::VARCHAR';
      selects.push(`
        SELECT 'workout' AS metric, ${typeExpr} AS workout_type,
          startDate, ${columnNames.has('enddate') ? 'endDate' : 'NULL::TIMESTAMP'} AS endDate,
          ${energy} AS energy_text, ${unit} AS explicit_unit
        FROM ${table}
        WHERE DATE(startDate) BETWEEN '${dateRange.start}' AND '${dateRange.end}'
      `);
    }

    // Preserve the sum of recorded durations. For distinct elapsed time,
    // count only each interval's extension beyond the latest preceding end.
    const query = `
      WITH observations AS (${selects.join('\nUNION ALL\n')})
      SELECT
        COUNT(*) AS total_workouts,
        COUNT(DISTINCT workout_type) AS workout_types,
        ${HAS_OVERLAP} AS has_overlap,
        BOOL_OR(endDate IS NULL OR endDate < startDate) AS invalid_time,
        BOOL_OR(kcal IS NULL OR kcal < 0 OR NOT isfinite(kcal)) AS invalid_energy,
        CASE WHEN NOT invalid_time THEN
          ROUND(SUM(DATE_DIFF('second', startDate, endDate)) / 3600.0, 1) END AS total_hours,
        CASE WHEN NOT invalid_time THEN
          ROUND(SUM(GREATEST(0, DATE_DIFF('second', GREATEST(startDate, prior_end), endDate))) / 3600.0, 1)
        END AS distinct_hours,
        CASE WHEN NOT (COALESCE(has_overlap, FALSE) OR invalid_time OR invalid_energy)
          THEN ROUND(SUM(kcal), 0) END AS total_calories
      FROM (${WORKOUT_ENERGY})
    `;

    const [workouts, types, overlap, invalidTime, invalidEnergy, hours, distinctHours, calories] =
      await this.runQuery(query);
    if (!workouts) return this.missingSection('Workouts', 'workouts');

    const details = [`${counted(workouts, 'workout record')} (${counted(types, 'type')})`];
    details.push(invalidTime ? 'duration unavailable (invalid intervals)' : `${hours} recorded hours`);
    if (overlap) {
      details.push(invalidTime ? 'overlapping workouts' : `${distinctHours} distinct hours after overlap`);
    }
    if (calories === null) {
      details.push(invalidEnergy
        ? 'workout calories withheld (missing or invalid energy values, or missing, unsupported or conflicting units)'
        : 'workout calories withheld');
    }
    const data = { totalWorkouts: workouts, workoutTypes: types, totalHours: hours, totalCalories: calories };
    return {
      title: 'Workouts',
      data: overlap ? { ...data, distinctHours } : data,
      summary: details.join('; ')
    };
  }

  private async generateCaloriesSection(dateRange: DateRange): Promise<ReportSection> {
    const active = 'hkquantitytypeidentifieractiveenergyburned';
    const tables = await this.ensureTables([active, 'hkquantitytypeidentifierbasalenergyburned']);
    if (tables.length === 0) return this.missingSection('Calories', 'calories');

    const sources = [];
    for (const table of tables) {
      sources.push(`SELECT '${table === active ? 'active' : 'basal'}' AS metric,
        startDate, endDate, ${KILOCALORIES} AS reading
        FROM (${await this.quantities(table, dateRange)})`);
    }

    // An absent component stays NULL, so only days with both contribute
    // to the combined average. Never add averages with unequal coverage.
    const query = `
      WITH observations AS (${sources.join('\nUNION ALL\n')}),
      daily AS (${DAILY_TOTALS}),
      paired AS (
        SELECT day,
          MAX(total) FILTER (WHERE metric = 'active') AS active_cal,
          MAX(total) FILTER (WHERE metric = 'basal') AS basal_cal,
          COUNT(*) FILTER (WHERE metric = 'active' AND total IS NULL) AS excluded_active,
          COUNT(*) FILTER (WHERE metric = 'basal' AND total IS NULL) AS excluded_basal,
          BOOL_OR(has_overlap) AS overlap_found, BOOL_OR(invalid) AS invalid_found
        FROM daily GROUP BY day
      )
      SELECT struct_pack(
        avgActive := ROUND(AVG(active_cal), 0),
        avgBasal := ROUND(AVG(basal_cal), 0),
        avgTotal := ROUND(AVG(active_cal + basal_cal), 0),
        activeDays := COUNT(active_cal),
        basalDays := COUNT(basal_cal),
        pairedDays := COUNT(active_cal + basal_cal),
        days := COUNT(*),
        excludedActive := SUM(excluded_active),
        excludedBasal := SUM(excluded_basal),
        overlap := BOOL_OR(overlap_found),
        invalid := BOOL_OR(invalid_found)
      ) AS calories
      FROM paired
    `;
    const [{
      avgActive, avgBasal, avgTotal, activeDays, basalDays, pairedDays, days,
      excludedActive, excludedBasal, overlap, invalid
    }] = await this.runQuery(query);
    if (!days) return this.missingSection('Calories', 'calories');

    const average = (value: number | null, count: bigint) =>
      value === null ? 'unavailable' : `${value} kcal/day (${counted(count, 'day')})`;
    const summary = `Daily calorie averages: active ${average(avgActive, activeDays)}, ` +
      `basal ${average(avgBasal, basalDays)}, combined ${average(avgTotal, pairedDays)}`;
    return {
      title: 'Calories',
      data: {
        averageActiveCalories: avgActive,
        averageBasalCalories: avgBasal,
        averageTotalCalories: avgTotal
      },
      summary: overlap || invalid
        ? `${summary}; excluded daily values: ${excludedActive} active, ${excludedBasal} basal (${exclusionReason(overlap, invalid)})`
        : summary
    };
  }

  private getReportTitle(
    type: 'weekly' | 'monthly' | 'custom',
    dateRange: DateRange
  ): string {
    // Date-only strings parse at UTC midnight. Format them in UTC as well so
    // local time zones west of Greenwich do not display the previous day.
    const dateFormatOptions: Intl.DateTimeFormatOptions = { timeZone: 'UTC' };
    const start = new Date(dateRange.start).toLocaleDateString(undefined, dateFormatOptions);
    const end = new Date(dateRange.end).toLocaleDateString(undefined, dateFormatOptions);

    switch (type) {
      case 'weekly':
        return `Weekly Health Report (${start} - ${end})`;
      case 'monthly':
        return `Monthly Health Report (${start} - ${end})`;
      case 'custom':
        return `Health Report (${start} - ${end})`;
    }
  }

  private daysBetween(start: string, end: string): number {
    const startDate = new Date(start);
    const endDate = new Date(end);
    const diffTime = Math.abs(endDate.getTime() - startDate.getTime());
    return Math.floor(diffTime / (1000 * 60 * 60 * 24)) + 1;
  }
}
