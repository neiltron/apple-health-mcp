# Architecture

Apple Health MCP is a local, tools-only MCP server over `stdio`. It catalogs a
directory of Simple Health Export CSV or HealthSave CSV files and loads only the tables needed by
each request into an in-memory DuckDB database.

## Runtime flow

1. `src/server.ts` reads `HEALTH_DATA_DIR`, `MAX_MEMORY_MB`, and `CACHE_SIZE`.
2. `HealthDataDB` creates an in-memory DuckDB database and applies its memory
   limit.
3. `FileCatalog` scans the export directory through the importer registry:
   each format importer's `detect` claims its files and maps them to canonical
   lowercase table names with a table kind. No data is loaded during startup.
4. An MCP request is dispatched to `health_schema`, `health_query`, or
   `health_report`.
5. `TableLoader` asks each required table's importer to materialize it into
   DuckDB — normalizing important columns and adding indexes for dates and
   metric types — and records the loaded state.
6. Results are cached in memory and returned through the MCP transport.

The process owns one DuckDB database. Nothing is persisted between launches.

## Components

### Format importers

`src/importers/` holds all ingestion-path format knowledge, one directory per
format. A `FormatImporter` carries a stable id and display name and exposes
two operations: `detect` scans the data directory and returns the tables the
format can produce (canonical lowercase names plus a table kind) without
materializing anything, and `load` materializes one table into DuckDB,
returning its row count. `src/importers/simple-csv/` owns the filename regexes
and the CSV dialect of Simple Health Export CSV; `src/importers/healthsave-csv/`
does the same for HealthSave CSV. Filename suffixes
such as export dates are removed from the table name during detection.

The registry enforces one format per data directory. When two importers claim
files in the same scan, the catalog records a typed conflict — surfaced
through `health_schema` with the fix (split the directories) — and keeps its
previous state rather than picking a winner.

### Catalog and lazy loading

`src/db/catalog.ts` is format-agnostic: it delegates scanning to the importer
registry and owns table lifecycle state (loaded, row count, last access).
Scans commit atomically, and entries whose files disappear are retained.
Kinds assigned at detection are the only source of table classification —
`health_report` and `health_schema` select workout tables by kind, never by
name pattern.

`src/db/loader.ts` finds catalog table names mentioned in a SQL query and
materializes those tables before execution (`ensureTablesForQuery`).

The name detection is intentionally simple substring matching, not a SQL
parser. A query can only trigger loading for a table already known to the
catalog.

### Normalization

The simple-csv importer's `load` performs these transformations:

- `startDate` and `endDate` become DuckDB timestamps.
- A quantity row's `value` becomes a number.
- A category row's label is retained as `valueText`; its numeric `value` is
  `NULL`.
- Columns specific to workout exports are retained as supplied.

Sleep and workout durations should be calculated from the timestamps. Duration
columns vary between export formats and are not treated as authoritative.

The conformance suite in `src/test-helpers/conformance.ts` asserts this
contract end-to-end for every importer; a new format adopts it by supplying
fixtures.

### HealthSave CSV

A HealthSave export is one CSV file with a row per reading
(`Date,Metric,Value,Unit,Source,...`), not one file per HealthKit type. The
importer claims a file by its header, so a Simple Health Export directory is
never claimed, and detection reads the metric column to list the tables. Each
table loads from the same file. Its mapping to the canonical contract:

- The 58 quantity metrics the app can export map to their
  `hkquantitytypeidentifier*` tables, typed with the HealthKit identifier.
- `sleep_<stage>` rows become one `hkcategorytypeidentifiersleepanalysis`
  table with the stage as a `HKCategoryValueSleepAnalysis*` label in
  `valueText`. HealthSave stores a segment's length in hours, so `endDate` is
  derived from it. The app's own nightly `sleep_total` summary is a separate
  `healthsave_sleep_total` table, so it never counts as extra sleep.
- `workout_duration`, `workout_calories`, `workout_distance` and
  `workout_elevation_gain` rows of one workout join into one row of
  `hkworkoutactivitytype`.
- `medication_*` rows load into `healthsave_medication_dose` with their dose
  columns.
- Any other metric loads into `healthsave_<metric>` with kind `other`, so it
  stays queryable. A metric name that is not plain lowercase snake_case cannot
  be a table name and is skipped.

Cumulative metrics (steps, energy, nutrition) are daily totals, not raw
samples. When several sources contributed, HealthSave also writes a per-source
row for the same day; the importer keeps only the `Total (deduplicated)` row
for that day so sums are not doubled. HealthSave records one timestamp per row,
so `endDate` equals `startDate` except for sleep and workouts. As in the other
importer, the clock time is kept and the UTC offset is dropped.

### Query safeguards

`health_query` has two control layers.

At startup, `setupDatabase` disables temporary disk storage. It limits file
access to `HEALTH_DATA_DIR`, disables external access, and locks these settings.
Reads and writes outside the data directory fail. URL access, `ATTACH`, and
extension installation also fail. The data directory stays readable and
writable so the importer can read CSV files. DuckDB can still load a bundled
extension. The query check rejects top-level `COPY` and `LOAD` statements.

Before execution, the server sends the SQL to DuckDB's `json_serialize_sql`
parser as a bound `VARCHAR`. The server accepts one analytical statement. The
supported forms include `SELECT`, joins, CTEs, subqueries, set operations,
FROM-first syntax, `DESCRIBE SELECT`, `SUMMARIZE`, `SHOW`, `TABLE`, and `VALUES`.
Comments and a trailing semicolon are valid. The server rejects invalid or
multiple statements. It also rejects top-level DDL, DML, `COPY`, `ATTACH`,
`INSTALL`, `LOAD`, `SET`, `RESET`, and `PRAGMA` statements.

The server also checks function names in the parsed syntax tree. It rejects
`enable_logging`, `disable_logging`, `truncate_duckdb_logs`, and `write_log`.
It rejects `query` and `json_execute_serialized_sql` because these functions can
hide a restricted operation. `query_table` and mathematical `log` remain
available. A parser or inspection failure stops the query.

These controls reduce accidental side effects from generated SQL. They do not
isolate the process. The supported configuration is a local `stdio` MCP server.
Do not expose it to an untrusted network client. Use process or OS isolation if
the server must accept untrusted SQL.

Remaining risks include expensive queries without a timeout or CPU limit,
future DuckDB functions with side effects, symbolic links in the data directory,
engine defects, and writes to the data directory.

Query results use an in-memory bounded cache. Aggregate queries receive a
ten-minute TTL. For non-aggregate queries, requests involving `CURRENT_DATE` or
`NOW()` receive one minute and other requests receive five minutes.

### Memory management

DuckDB receives the configured memory limit, which defaults to 2048MB and is
overridden by `MAX_MEMORY_MB`. A two-year multi-table export holds roughly
1 GiB resident, so the default leaves headroom for loading full history.

`max_temp_directory_size` is set to `0 bytes`. DuckDB therefore cannot spill to
a temporary directory, which keeps health rows out of files on disk and turns an
over-capacity load into an explicit error instead of silent disk use.

A periodic manager also estimates loaded-table memory from row counts and evicts
least-recently-used tables under pressure. This estimate is approximate.

## History loading

A table's first request loads its full CSV history. There is no date window, so
the rows a query can reach are limited only by the export itself. A row is
excluded only when its `startDate` cannot be cast to a timestamp, or when the
file shape has a `value` column and that value is null.

The load is a single pass: one `CREATE TABLE AS SELECT` reads the CSV straight
into the typed final table. The simple-csv importer sniffs the file's columns
with `DESCRIBE` first, which samples rather than materializes, so the
projection matches the quantity, category, or workout shape it was given. Staging raw
VARCHAR rows in a separate table beforehand would hold two copies resident and
roughly double peak memory for a large export.

A failed load drops the partially created table and raises. The failure
propagates to the calling tool rather than leaving an empty table that looks
like an export with no data.

## Transport constraints

The server uses MCP over process stdin/stdout. stdout must contain protocol
messages only; diagnostics belong on stderr. The server itself performs no
remote calls and does not upload health data, but returned results pass to the
MCP client and are subject to that client's data handling.

## Current boundaries

- Simple Health Export CSV and HealthSave CSV are the registered ingest
  formats; the importer interface exists so Apple Health XML and Health Auto
  Export can be added without touching the catalog or loader.
- One export format per data directory.
- The database is in memory and is rebuilt per process; incremental or
  persistent import is planned future work.
- Query inspection accepts one DuckDB SELECT-family analytical statement and
  blocks five selected operational functions; lazy-load table detection is
  still string-based.
- The implementation exposes tools only—no resources, prompts, HTTP transport,
  or hosted service.
