# Querying Apple Health data

Apple Health MCP exposes export files as lowercase DuckDB table names. Because
the exact files vary by export, call `health_schema` before writing SQL.

## Data model

Recognized filenames map to tables such as:

| Export file prefix | Example table |
| --- | --- |
| `HKQuantityTypeIdentifierHeartRate` | `hkquantitytypeidentifierheartrate` |
| `HKQuantityTypeIdentifierStepCount` | `hkquantitytypeidentifierstepcount` |
| `HKCategoryTypeIdentifierSleepAnalysis` | `hkcategorytypeidentifiersleepanalysis` |
| `HKWorkoutActivityTypeRunning` | `hkworkoutactivitytyperunning` |

Export-date suffixes are removed. Workout exports may produce one combined
table or separate tables for different activities.

Common normalized columns are:

- `startDate`, `endDate`: DuckDB timestamps
- `sourceName`: device or app that recorded the row
- `unit`: measurement unit when present
- `value`: numeric value for quantity measurements
- `valueText`: original label for category measurements

Always inspect `unit` before combining measurements. Multiple devices can also
record overlapping rows, so naïve sums may overcount some metrics.

## Quantity examples

Daily heart-rate statistics for readings already expressed in beats per minute:

```sql
SELECT
  DATE(startDate) AS date,
  ROUND(AVG(value), 1) AS average_bpm,
  ROUND(MIN(value), 1) AS minimum_bpm,
  ROUND(MAX(value), 1) AS maximum_bpm,
  COUNT(*) AS readings
FROM hkquantitytypeidentifierheartrate
WHERE startDate >= CURRENT_DATE - INTERVAL '7 days'
  AND LOWER(TRIM(unit)) IN ('count/min', 'bpm')
GROUP BY DATE(startDate)
ORDER BY date DESC;
```

Daily step totals, separated by source and unit so possible overlap remains
visible:

```sql
SELECT
  DATE(startDate) AS date,
  sourceName,
  unit,
  SUM(value) AS steps
FROM hkquantitytypeidentifierstepcount
WHERE startDate >= CURRENT_DATE - INTERVAL '30 days'
GROUP BY DATE(startDate), sourceName, unit
ORDER BY date DESC, sourceName;
```

## Category and sleep examples

Category labels are stored in `valueText`, not the numeric `value` column.
Calculate durations from the timestamps:

```sql
SELECT
  DATE(startDate) AS night,
  valueText AS stage,
  ROUND(SUM(DATE_DIFF('second', startDate, endDate)) / 3600.0, 2) AS hours
FROM hkcategorytypeidentifiersleepanalysis
WHERE startDate >= CURRENT_DATE - INTERVAL '14 days'
GROUP BY DATE(startDate), valueText
ORDER BY night DESC, stage;
```

Matching asleep labels excludes awake and in-bed rows. This raw sum still
counts overlapping time twice; use `health_report` to combine overlaps:

```sql
SELECT
  DATE(startDate) AS night,
  ROUND(SUM(DATE_DIFF('second', startDate, endDate)) / 3600.0, 2) AS hours_asleep
FROM hkcategorytypeidentifiersleepanalysis
WHERE LOWER(valueText) LIKE '%asleep%'
  AND startDate >= CURRENT_DATE - INTERVAL '14 days'
GROUP BY DATE(startDate)
ORDER BY night DESC;
```

## Workouts

Use the `commonPatterns.workouts` list returned by `health_schema` to discover
the workout tables in a particular export. Workout duration should be computed
as:

```sql
DATE_DIFF('second', startDate, endDate) / 60.0
```

The `health_report` tool already aggregates across every discovered workout
table and is usually the easiest way to request a weekly or monthly overview.

## Tool arguments

`health_query` accepts:

```json
{
  "query": "SELECT ...",
  "format": "json"
}
```

`format` can be `json`, `csv`, or `summary`. `health_query` accepts one DuckDB
analytical statement. Comments and a trailing semicolon are valid. See
[Query safeguards](architecture.md#query-safeguards) for supported statements
and restricted operations.

CSV results contain CSV text, without an extra JSON string wrapper. Dates use
ISO strings, as they do in JSON results. SQL text values are returned unchanged.

The CSV importer currently removes the source timezone offset and stores local
clock times as DuckDB `TIMESTAMP` values. The binding returns these as JavaScript
`Date` values. The `Z` in their output does not recover the original UTC instant.
Use `CAST(startDate AS VARCHAR)` to return the stored clock time as text. Output
formatting does not change SQL date grouping or correct the import timezone model.

`health_report` accepts `weekly`, `monthly`, or `custom` reports. Custom reports
require `start_date` and `end_date` as real, zero-padded `YYYY-MM-DD` dates.
Both endpoints are inclusive, so equal dates select one day. The server rejects
malformed or nonexistent dates and ranges where `start_date` is later than
`end_date` before loading any tables.

Optional `include_metrics` values are `heart_rate`, `activity`, `sleep`, `workouts`, and
`calories`. Set `include_coverage` to `true` to add daily counts to the selected
heart rate, activity and calorie sections. Omit it or pass `false` for the
usual report without coverage. Sleep and workouts are unchanged.

## DuckDB 2 result compatibility

- Use unique aliases, especially on joins. As in 1.4.7, repeated labels produce
  one column with the **last** value. Generated labels for expressions such as
  `EXTRACT` and casts can change. Select specific metadata columns rather than
  `*`: `duckdb_columns()` now includes `tags`, `is_generated` and
  `generation_expression`. Floating-point results at rounding ties can differ.
- `BIGINT` and `HUGEINT` are strings in JSON. Clock times and `BIT` remain
  text. `INTERVAL` keeps numeric `months`, `days` and `micros`, subject to
  JavaScript number precision. Timestamps truncate to milliseconds toward zero.
  Infinite and out-of-range dates and timestamps return JSON `null` or an empty
  CSV field. Cast to `VARCHAR` to preserve those distinctions.
- In JSON, `LIST` remains an array and named `STRUCT` remains an object.
  Unnamed tuples such as `row(1, 2)` now return `[1, 2]` instead of losing all
  but the last field. CSV lists now use ISO dates rather than the host's local
  date format. For a named `STRUCT` in CSV, select individual fields or use
  `to_json(...)` in SQL to avoid `[object Object]`.
- `MAP`, `VARIANT` and fixed-length `ARRAY` remain display strings, not a
  round-trip encoding. Nested timestamps with time zones display in UTC.
  Number formatting and quoting can differ from DuckDB's own `CAST AS VARCHAR`.
  In particular, as in 1.4.7, fixed arrays do not quote individual strings:
  a comma is ambiguous and `'NULL'` looks like a missing value. Use `to_json(...)`
  in SQL for unambiguous structured text.
- The native binding cannot reliably return a `STRUCT` field named `__proto__`.
  Results declaring such a field, even nested, are rejected rather than silently
  dropping it. Rename the field or cast the struct to `VARCHAR` in SQL. This
  limitation does not apply to top-level column aliases. Dynamic `VARIANT`
  object keys aren't declared; use `to_json(...)` in SQL if such keys may occur.

## Daily coverage

For example, request three days of steps:

```json
{
  "report_type": "custom",
  "start_date": "2025-01-01",
  "end_date": "2025-01-03",
  "include_metrics": ["activity"],
  "include_coverage": true
}
```

If one day recorded zero steps, one had no rows and one had overlapping
observations, the Activity section returns this `coverage` alongside `data`:

```json
{ "daysWithRows": 2, "daysUsed": 1, "daysExcluded": 1, "daysWithoutRows": 1 }
```

- `daysWithRows` counts distinct local `startDate` dates in loaded rows.
- `daysUsed` counts dates that contributed to the average, including valid
  zeroes. A heart-rate date with both valid and invalid readings counts once
  as used. For steps and energy the entire daily total must be usable.
- `daysExcluded` counts dates with rows but no usable measurement for that
  metric (`daysWithRows - daysUsed`).
- `daysWithoutRows` counts the remaining dates in the inclusive period
  (`period.days - daysWithRows`). Missing days never count as measured zeroes.

Heart Rate and Activity return `coverage: null` if the corresponding table
is absent. A present table with no rows in range instead reports all dates
as `daysWithoutRows`. The Calories section reports the same counts separately
in `coverage.active` and `coverage.basal`, each `null` if its table is absent.
`coverage.pairedDays` counts dates usable for **both** components, the only
ones used for the combined average. It is zero if either table is absent.

These counts describe the loaded export, not expected sampling frequency or
how much of each day a device was worn. One valid reading can make a heart-rate
day usable.

## How `health_report` calculates totals

Reports select rows by `startDate` in the inclusive date range. They compare
only those rows, using the stored local clock times described above, not UTC
instants or Apple Health's device priorities. An interval that starts before the
range is ignored even if it ends inside the range. Conversely, the full interval
counts if it starts inside the range. Changing the range can therefore change
which overlaps are detected and which daily totals are available.

A `null` measurement means the report cannot give that number, not that it was
zero. A section with no records still returns `data: {}`. Negative step counts,
energy measurements (including workout energy) and heart rates are invalid;
recorded zeroes are valid. Check the section summary for exclusions. These
counts cover loaded rows only: the importer already omits unparseable starts
and rows with a blank `value` field before reporting.

- **Sleep:** Count the union of positive-duration asleep intervals across
  sources and stages. Ignore awake and in-bed rows. A chain of overlapping
  intervals counts once on its earliest start date, even across midnight.
  Adjacent intervals stay separate. `nightsTracked` counts distinct start dates
  after merging, not inferred sleep sessions. The summary counts excluded
  asleep intervals with missing, equal or earlier end times. If none are valid,
  the hours are `null`, not zero.
- **Steps and energy:** Add only non-overlapping observations of each metric.
  Adjacent intervals are fine. A point sample is valid unless it falls inside
  another interval or shares a start time. Overlaps within or between sources,
  invalid values or intervals, and missing or unsupported units exclude the
  affected start dates for that metric. Other days still contribute to averages.
  Steps require `count`; `activeDays` counts usable dates and `totalSteps` is
  withheld if any step date was excluded.
- **Calories:** Active and basal energy are separate metrics. Each average uses
  its own usable dates; the combined average uses only dates with both. For
  example, an export with just active energy has `null` basal and combined
  averages. Energy is reported in kcal. Supported units are case-sensitive:
  `1 kcal` = [`1 Cal`](https://developer.apple.com/documentation/healthkit/hkunit/largecalorie())
  = [`1000 cal`](https://developer.apple.com/documentation/healthkit/hkunit/smallcalorie())
  = `4.184 kJ` = `4184 J`.
- **Heart rate:** Each valid reading counts equally, regardless of duration.
  Even matching source labels, timestamps and values do not reliably identify
  a single sample, so duplicates can influence the average and reading count.
  `count/min` and `bpm` are beats per minute; `count/s` is multiplied by 60.
  Invalid values and missing or unsupported units are excluded from statistics
  and reading counts.
- **Workouts:** `totalWorkouts` counts records. `totalHours` sums their recorded
  timestamp spans, not the exported `duration`. When records overlap, the
  report also gives `distinctHours` (time counted once) and withholds
  `totalCalories`. Missing or reversed end times prevent duration and energy
  totals. For energy, `totalEnergyBurned` must include a supported unit (e.g.
  `418.4 kJ`) or have one in `totalEnergyBurnedUnit`. If both give a unit they
  must match. A bare `400` alone does **not** establish kcal. Any missing,
  invalid or ambiguous workout energy withholds the total, not just that row.

## Available history

The first query that touches a table loads that table's full CSV history, so
the range a query can reach is whatever the export contains. The date
predicates in the examples above are query filters you can widen or drop; the
server adds no window of its own.

A row is omitted only when its `startDate` cannot be parsed as a timestamp, or
when the file has a `value` column and that row's value is empty. Loaded tables
live in memory for the life of the server process, bounded by `MAX_MEMORY_MB`
(2048MB by default); a very large export may need that raised.
