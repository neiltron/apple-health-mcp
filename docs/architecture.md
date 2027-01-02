# Architecture

Apple Health MCP is a local MCP server over `stdio`. It catalogs a
directory of Simple Health Export CSV files and loads only the tables needed by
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

`src/server.ts` keeps one `withHealth(config, use)` session open for the
stdio connection. The adapter owns argument validation, protocol responses
and stderr diagnostics. `src/health.ts` provides `schema`, `tables`, `query`
and `report` over one in-memory database. Nothing is persisted between launches.

On stdin EOF or the first SIGINT or SIGTERM, the adapter stops reading and
the session drains outstanding operations, imports and memory checks before
closing DuckDB. The adapter lets pending replies finish writing, which can
block if a client stays connected but stops reading. EOF does not count as a
signal. After the first explicit signal, a second SIGINT or SIGTERM can
terminate the process without waiting for cleanup or delivery.

## Components

### DuckDB binding

`@duckdb/node-api` is pinned to `2.0.1-r.2` and left external in the Node
bundle. npm installs the appropriate native binding as an optional dependency.
Each `HealthDataDB` opens its own in-memory instance, shares pending connection
opens by ID and closes each materialized result after reading it, including on
errors. `src/db/result.ts` adapts [query results](querying.md#duckdb-2-result-compatibility)
before they reach the tools and cache.

The pin also matters for `json_serialize_sql`: DuckDB 2 represents function
arguments as `arguments[].expression`, literal strings and booleans as
`literal.kind`/`literal.text`, and unqualified `SHOW` targets directly on the
show reference. Recheck these shapes and scoped discovery before upgrading.
Discovery parses the SQL; it does not prepare or bind the user's statement to
find table names, which can evaluate expressions.

### Format importers

`src/importers/` holds all ingestion-path format knowledge, one directory per
format. A `FormatImporter` carries a stable id and display name and exposes
two operations: `detect` scans the data directory and returns the tables the
format can produce (canonical lowercase names plus a table kind) without
materializing anything, and `load` materializes one table into DuckDB,
returning its row count. `src/importers/simple-csv/` is the only importer
today and owns the filename regexes and the CSV dialect. Filename suffixes
such as export dates are removed from the table name during detection.

The registry enforces one format per data directory. When two importers claim
files in the same scan, the catalog records a typed conflict — surfaced
through `health_schema` with `error` and `suggestion` (split the directories)
— and keeps its previous state rather than picking a winner. The conflict
stays recorded across unrelated scan failures until a non-conflicting scan
succeeds; `health://tables` keeps its `{ totalTables, tables }` response shape.

### Catalog and lazy loading

`src/db/catalog.ts` is format-agnostic: it delegates scanning to the importer
registry and owns table lifecycle state (loaded, row count, last access).
Scans commit atomically, and entries whose files disappear are retained.
Kinds assigned at detection are the only source of table classification —
`health_report` and `health_schema` select workout tables by kind, never by
name pattern.

After the query checks pass, `src/db/query-tables.ts` walks the same DuckDB
syntax tree for base tables, accounting for CTE scope and qualified names.
`src/db/loader.ts` matches these names case-insensitively against the catalog
and loads only exact matches (`ensureTablesForQuery`). A query for
`HKQuantityTypeIdentifierHeartRateVariabilitySDNN` does not load
`HKQuantityTypeIdentifierHeartRate`, even if the shorter name also appears in
a comment, alias, or ordinary string literal.

In DuckDB 2, a direct `SHOW X` targets the physical table even inside a query
with a CTE named `X`; `DESCRIBE X` and `SHOW TABLE X` use that CTE. Likewise,
`query_table('main.X')` can resolve to the CTE, whereas `FROM main.X` and
`query_table('memory.main.X')` target the physical table.

For `query_table` and functions such as `pragma_table_info`, prefer literal
names or bare identifiers. `query_table` also accepts lists, including
`list_append`. The loader looks through casts, `lower` and `upper` for
case-insensitive matching. It recognizes literal strings joined by `||` or
`concat`, single-argument `trim`/`ltrim`/`rtrim` on a literal, and `coalesce`
with a string literal first. It matches complete names, not fragments or
fallbacks that might name an unrelated table.

A `CASE` arm is selected only for literal booleans (`TRUE`, `FALSE`, or a
cast of `'t'`, `'f'`, `'true'` or `'false'` to boolean). The loader does not
run SQL to resolve names or load every possible branch.
Computed predicates such as `WHEN 1=1` and more complex expressions may
require the table to be loaded already.

A targeted lookup such as `SELECT column_name FROM information_schema.columns
WHERE table_name = 'hkquantitytypeidentifierstepcount'` loads that table first.
This applies to literal `=`, `IN (...)`, and exact `LIKE`/`ILIKE` filters
(no `%` or `_` wildcards) on `table_name` in the same `SELECT`'s `WHERE`
clause as `information_schema.columns`, `information_schema.tables`,
`duckdb_columns` or `duckdb_tables` (including the DuckDB function forms).
Discovery does not follow an outer filter through a CTE or subquery, inspect
`JOIN ... ON` for metadata filters, or expand wildcard searches. These queries
may see only already-loaded tables. Use `health_schema` to discover exports.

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

### Query safeguards

`health_query` has two control layers.

At startup, `HealthDataDB.initialize` disables temporary disk storage. It limits file
access to `HEALTH_DATA_DIR`, disables external access, and locks these settings.
Reads and writes outside the data directory fail. URL access, `ATTACH`, and
extension installation also fail. The data directory stays readable and
writable so the importer can read CSV files. DuckDB can still load a bundled
extension. The query check rejects top-level `COPY` and `LOAD` statements.

Before loading tables, looking up cached results or executing a query, the
server sends the SQL to DuckDB's `json_serialize_sql` parser as a bound
`VARCHAR`. The server accepts one analytical statement. The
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

### Result caching

`health_query` and `health_report` share a bounded in-memory SQL result cache.
After loading the required tables, both tools check the loader's generation.
The generation advances when a load or drop finishes. Skipped evictions do
not count, but failed and superseded imports do: the old table may already
have been dropped. The next lookup after a generation change clears the
entire cache, since joins and metadata queries can observe changes beyond a
single named table. While any load or drop is underway, requests bypass the
cache. A query that finishes in a different generation returns its rows to
its caller without caching them.

For example, when `health_schema` loads a new dated StepCount CSV in place of
the previous one, identical SQL immediately uses the new rows. A catalog scan
alone does not reload a table whose path is unchanged. In-place edits to a
loaded file require eviction and reload or a server restart.

Within a generation, SQL containing `GROUP BY`, `AVG(` or `SUM(` receives a
ten-minute TTL. Otherwise `CURRENT_DATE` or `NOW()` gives one minute and all
other SQL (including a plain `COUNT(*)`) gets five minutes.

### Memory management

DuckDB receives the configured memory limit, which defaults to 2048MB and is
overridden by `MAX_MEMORY_MB`. A two-year multi-table export holds roughly
1 GiB resident, so the default leaves headroom for loading full history.

`temp_directory` is empty and `max_temp_directory_size` is `0 bytes`. The
first setting prevents implicit access to `.tmp` under the working directory;
the second sets the spill capacity to zero. A load too large for memory fails
rather than spilling health rows to disk.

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

Concurrent requests for the same canonical table share one import, including
failure cleanup. A failed load drops the partially created table and raises
for all waiters; the next request can retry. If a refresh selects a different
path during import, the loader rechecks the new source rather than marking it
loaded with the old row count. Eviction skips in-flight loads, and requests
arriving during a drop wait for it before deciding whether to reload.

## Transport constraints

The server uses MCP over process stdin/stdout. stdout must contain protocol
messages only; diagnostics belong on stderr. The server itself performs no
remote calls and does not upload health data, but returned results pass to the
MCP client and are subject to that client's data handling.

## Current boundaries

- Simple Health Export CSV is the only registered ingest format; the importer
  interface exists so Apple Health XML and Health Auto Export can be added
  without touching the catalog or loader.
- One export format per data directory.
- The database is in memory and is rebuilt per process; incremental or
  persistent import is planned future work.
- Query inspection accepts one DuckDB SELECT-family analytical statement and
  blocks the selected operational functions listed above.
- The server runs locally over `stdio`—no HTTP transport or hosted service.
