import type { HealthDataDB } from '../db/database';
import type { QueryCache } from '../core/cache';
import type { FileCatalog } from '../db/catalog';
import type { TableLoader } from '../db/loader';
import type { HealthReportArgs } from '../types';
import {
  BEATS_PER_MINUTE, DAILY_TOTALS, HAS_OVERLAP, KILOCALORIES, WORKOUT_ENERGY
} from './report-measurements';

// A typed, empty branch supplies NULL for absent optional columns without a
// separate schema query on cache hits. Only catalog names and fixed report
// column names belong here, never names taken directly from CSV headers.
function reportSource(table: string, ...textColumns: string[]): string {
  const defaults = ['NULL::TIMESTAMP AS endDate', ...textColumns.map(name => `NULL::VARCHAR AS ${name}`)];
  return `(SELECT * FROM ${table} UNION ALL BY NAME SELECT ${defaults.join(', ')} WHERE FALSE)`;
}

function counted(count: bigint, label: string): string {
  return `${count} ${label}${Number(count) === 1 ? '' : 's'}`;
}

function exclusionReason(overlap: boolean, invalid: boolean): string {
  const reasons = [];
  if (overlap) reasons.push('overlapping observations');
  if (invalid) reasons.push('invalid values, intervals or unsupported/missing units');
  return reasons.join('; ');
}

interface DayCoverage {
  daysWithRows: number;
  daysUsed: number;
  daysExcluded: number;
  daysWithoutRows: number;
}

interface CalorieCoverage {
  active: DayCoverage | null;
  basal: DayCoverage | null;
  pairedDays: number;
}

interface ReportSection {
  title: string;
  data: any;
  summary: string;
  coverage?: DayCoverage | CalorieCoverage | null;
}

interface DateRange {
  start: string;
  end: string;
}

interface ReportPeriod extends DateRange {
  days: number;
}

export class InvalidReportPeriodError extends Error {}

// Only canonical date-only strings parse consistently at UTC midnight.
// Round-trip to reject dates like February 30 that JS silently normalizes.
function reportDateMillis(value: string): number {
  const date = new Date(value);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    !Number.isFinite(date.getTime()) ||
    date.toISOString().slice(0, 10) !== value
  ) {
    throw new InvalidReportPeriodError('Report dates must be valid calendar dates in YYYY-MM-DD form');
  }
  return date.getTime();
}

// Day counts are bounded by the period. Serialize them as numbers rather
// than passing DuckDB's bigint counts through the MCP string conversion.
function dayCoverage(period: ReportPeriod, used: bigint, excluded: bigint | null): DayCoverage {
  const daysUsed = Number(used);
  const daysExcluded = Number(excluded ?? 0);
  const daysWithRows = daysUsed + daysExcluded;
  return { daysWithRows, daysUsed, daysExcluded, daysWithoutRows: period.days - daysWithRows };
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
    const { report_type, start_date, end_date, include_metrics, include_coverage = false } = args;

    // Determine date range
    const dateRange = this.getDateRange(report_type, start_date, end_date);
    const period = { ...dateRange, days: this.daysBetween(dateRange.start, dateRange.end) };

    // Determine which metrics to include
    const metrics = include_metrics ?? DEFAULT_METRICS;

    // Generate report sections
    const sections: ReportSection[] = [];

    // A load or query failure stops the report so the MCP server returns a tool
    // error. Absent metrics are reported as missing sections, not as failures.
    for (const metric of metrics) {
      const section = await this.generateSection(metric, period);
      if (!section) continue;
      // Keep the same aggregate SQL and cache entries with either flag value.
      if (!include_coverage) delete section.coverage;
      sections.push(section);
    }

    // Create final report
    return {
      title: this.getReportTitle(report_type, dateRange),
      period,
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
        throw new InvalidReportPeriodError('Start and end dates required for custom reports');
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
    dateRange: ReportPeriod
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

  private quantities(table: string, range: DateRange): string {
    return `SELECT startDate, endDate,
        CASE WHEN value >= 0 THEN value END AS amount,
        TRIM(unit) AS measurement_unit
      FROM ${reportSource(table, 'unit')}
      WHERE DATE(startDate) BETWEEN '${range.start}' AND '${range.end}'`;
  }

  private async generateHeartRateSection(dateRange: ReportPeriod): Promise<ReportSection> {
    const [table] = await this.ensureTables(['hkquantitytypeidentifierheartrate']);
    if (!table) return { ...this.missingSection('Heart Rate', 'heart rate'), coverage: null };

    const query = `
      WITH readings AS (
        SELECT startDate, ${BEATS_PER_MINUTE} AS bpm
        FROM (${this.quantities(table, dateRange)})
      )
      SELECT
        ROUND(AVG(bpm) FILTER (WHERE isfinite(bpm)), 1) AS avg_hr,
        ROUND(MIN(bpm) FILTER (WHERE isfinite(bpm)), 1) AS min_hr,
        ROUND(MAX(bpm) FILTER (WHERE isfinite(bpm)), 1) AS max_hr,
        COUNT(*) FILTER (WHERE isfinite(bpm)) AS total_readings,
        COUNT(DISTINCT DATE(startDate)) FILTER (WHERE isfinite(bpm)) AS days_with_data,
        COUNT(*) - total_readings AS excluded,
        COUNT(DISTINCT DATE(startDate)) - days_with_data AS excluded_days
      FROM readings
    `;
    const [avgHr, minHr, maxHr, readings, days, excluded, excludedDays] = await this.runQuery(query);
    const coverage = dayCoverage(dateRange, days, excludedDays);
    if (!readings && !excluded) return { ...this.missingSection('Heart Rate', 'heart rate'), coverage };

    // Matching local timestamps and source labels do not identify a sample.
    // Avoid guessing which readings to discard and state the weighting.
    const summary = readings
      ? `Average heart rate: ${avgHr} bpm (${minHr}-${maxHr} bpm) across ${counted(days, 'day')}; ` +
        'valid readings count equally, including possible duplicates'
      : 'Heart rate unavailable';
    return {
      title: 'Heart Rate',
      coverage,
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

  private async generateActivitySection(dateRange: ReportPeriod): Promise<ReportSection> {
    const [table] = await this.ensureTables(['hkquantitytypeidentifierstepcount']);
    if (!table) return { ...this.missingSection('Activity', 'activity'), coverage: null };

    const query = `
      WITH observations AS (
        SELECT 'steps' AS metric, startDate, endDate,
          CASE WHEN measurement_unit = 'count' THEN amount END AS reading
        FROM (${this.quantities(table, dateRange)})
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
    const coverage = dayCoverage(dateRange, activeDays, excluded);
    if (!activeDays && !excluded) return { ...this.missingSection('Activity', 'activity'), coverage };

    const average = activeDays
      ? `Average ${Number(avgSteps).toLocaleString()} steps/day across ${counted(activeDays, 'day')}`
      : 'Step average unavailable';
    return {
      title: 'Activity',
      coverage,
      data: { averageDailySteps: avgSteps, totalSteps, activeDays },
      summary: excluded
        ? `${average}; total withheld; excluded ${counted(excluded, 'day')} (${exclusionReason(overlap, invalid)})`
        : `${average} (${Number(totalSteps).toLocaleString()} total)`
    };
  }

  private async generateSleepSection(dateRange: DateRange): Promise<ReportSection> {
    const [table] = await this.ensureTables(['hkcategorytypeidentifiersleepanalysis']);
    if (!table) return this.missingSection('Sleep', 'sleep');

    // A nested stage may end before the next one starts, while an earlier
    // record still covers both. Compare against *all* prior ends, not LAG.
    // Touching intervals stay separate, preserving the start-date convention.
    const query = `
      WITH samples AS (
        SELECT startDate, endDate
        FROM ${reportSource(table)}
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
      const source = reportSource(table, 'type', 'activityType', 'totalEnergyBurned', 'totalEnergyBurnedUnit');
      selects.push(`
        SELECT 'workout' AS metric, COALESCE(activityType, type, '${table}') AS workout_type,
          startDate, endDate, TRIM(totalEnergyBurned) AS energy_text,
          NULLIF(TRIM(totalEnergyBurnedUnit), '') AS explicit_unit
        FROM ${source}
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

  private async generateCaloriesSection(dateRange: ReportPeriod): Promise<ReportSection> {
    const active = 'hkquantitytypeidentifieractiveenergyburned';
    const basal = 'hkquantitytypeidentifierbasalenergyburned';
    const tables = await this.ensureTables([active, basal]);
    if (tables.length === 0) {
      return {
        ...this.missingSection('Calories', 'calories'),
        coverage: { active: null, basal: null, pairedDays: 0 }
      };
    }

    const sources = [];
    for (const table of tables) {
      sources.push(`SELECT '${table === active ? 'active' : 'basal'}' AS metric,
        startDate, endDate, ${KILOCALORIES} AS reading
        FROM (${this.quantities(table, dateRange)})`);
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
    const coverage = {
      active: tables.includes(active) ? dayCoverage(dateRange, activeDays, excludedActive) : null,
      basal: tables.includes(basal) ? dayCoverage(dateRange, basalDays, excludedBasal) : null,
      pairedDays: Number(pairedDays)
    };
    if (!days) return { ...this.missingSection('Calories', 'calories'), coverage };

    const average = (value: number | null, count: bigint) =>
      value === null ? 'unavailable' : `${value} kcal/day (${counted(count, 'day')})`;
    const summary = `Daily calorie averages: active ${average(avgActive, activeDays)}, ` +
      `basal ${average(avgBasal, basalDays)}, combined ${average(avgTotal, pairedDays)}`;
    return {
      title: 'Calories',
      coverage,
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
    const startTime = reportDateMillis(start);
    const endTime = reportDateMillis(end);
    if (startTime > endTime) {
      throw new InvalidReportPeriodError('start_date must be on or before end_date');
    }
    return (endTime - startTime) / (1000 * 60 * 60 * 24) + 1;
  }
}
