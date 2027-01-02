/* oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/no-unknown-returns, anti-slop/require-safety-comment-for-type-assertion -- Focused partial class doubles exercise fail-closed and ordering paths without constructing unrelated native DuckDB state. */
import { describe, test, expect, spyOn, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HealthDataDB, type QueryInspection } from '../db/database';
import { FileCatalog } from '../db/catalog';
import { defaultRegistry } from '../importers';
import { TableLoader } from '../db/loader';
import { QueryCache } from '../core/cache';
import { HealthQueryTool } from './health-query';
import { escapeSqlLiteral } from '../utils';
import { writeCsv } from '../test-helpers/csv-fixtures';

let testRoot: string;
let dataDir: string;
let db: HealthDataDB;
let loader: TableLoader;
let cache: QueryCache;
let tool: HealthQueryTool;

beforeAll(async () => {
  testRoot = mkdtempSync(join(tmpdir(), 'health-query-test-'));
  dataDir = join(testRoot, 'data');
  mkdirSync(dataDir);

  const header = [
    'sep=,',
    'type,sourceName,sourceVersion,productType,device,startDate,endDate,unit,value'
  ];
  writeFileSync(
    join(dataDir, 'HKQuantityTypeIdentifierHeartRate.csv'),
    [...header, 'HKQuantityTypeIdentifierHeartRate,Apple Watch,10.0,Watch7,1,2019-04-08 07:15:00 +0000,2019-04-08 07:15:00 +0000,count/min,62'].join('\r\n') + '\r\n'
  );
  writeFileSync(
    join(dataDir, 'HKQuantityTypeIdentifierStepCount.csv'),
    [...header, 'HKQuantityTypeIdentifierStepCount,iPhone,16.0,iPhone15,2,2019-04-08 08:00:00 +0000,2019-04-08 08:15:00 +0000,count,1200'].join('\r\n') + '\r\n'
  );

  db = new HealthDataDB({ dataDir, maxMemoryMB: 512 });
  await db.initialize();
  const catalog = new FileCatalog(dataDir, defaultRegistry());
  await catalog.initialize();
  loader = new TableLoader(db, catalog);
  cache = new QueryCache(10);
  tool = new HealthQueryTool(db, cache, loader);
});

afterAll(async () => {
  await db.close();
  rmSync(testRoot, { recursive: true, force: true });
});

describe('HealthQueryTool accepted queries', () => {
  test('runs a plain SELECT', async () => {
    const result = await tool.execute({
      query: 'SELECT COUNT(*) as count FROM hkquantitytypeidentifierheartrate'
    });
    expect(result.rowCount).toBe(1);
    expect(Number(result.rows[0][0])).toBe(1);
  });

  test('allows OFFSET and words that merely contain a forbidden statement', async () => {
    const result = await tool.execute({
      query:
        'SELECT value FROM hkquantitytypeidentifierheartrate ORDER BY startDate LIMIT 1 OFFSET 0'
    });
    expect(result.rowCount).toBe(1);
  });

  // Pin the supported SELECT-family corpus explicitly. Statement count does
  // not constrain joins, CTEs, subqueries, set operations, or DuckDB's other
  // parser-classified analytical forms.
  const compatibilityCorpus: Array<[string, string]> = [
    [
      'a join across two catalog tables',
      `SELECT heart.value AS heart_rate, steps.value AS steps
       FROM hkquantitytypeidentifierheartrate heart
       JOIN hkquantitytypeidentifierstepcount steps
         ON DATE(heart.startDate) = DATE(steps.startDate)`
    ],
    [
      'multiple CTEs feeding a scalar subquery',
      `WITH samples AS (
         SELECT DATE(startDate) AS day, value
         FROM hkquantitytypeidentifierheartrate
       ), daily AS (
         SELECT day, AVG(value) AS avg_hr FROM samples GROUP BY day
       ) SELECT (SELECT MAX(avg_hr) FROM daily) AS peak_daily_average`
    ],
    [
      'a correlated subquery in WHERE',
      `SELECT value FROM hkquantitytypeidentifierheartrate a
       WHERE value = (SELECT MAX(value) FROM hkquantitytypeidentifierheartrate b
                      WHERE DATE(b.startDate) = DATE(a.startDate))`
    ],
    [
      'a scalar subquery in the select list',
      `SELECT value, (SELECT COUNT(*) FROM hkquantitytypeidentifierheartrate) AS total
       FROM hkquantitytypeidentifierheartrate`
    ],
    ['UNION', 'SELECT 1 AS value UNION SELECT 1 AS value'],
    ['UNION ALL', 'SELECT 1 AS value UNION ALL SELECT 1 AS value'],
    ['INTERSECT', 'SELECT 1 AS value INTERSECT SELECT 1 AS value'],
    ['EXCEPT', 'SELECT 1 AS value EXCEPT SELECT 2 AS value'],
    ['FROM-first syntax', 'FROM hkquantitytypeidentifierheartrate SELECT AVG(value)'],
    [
      'DESCRIBE SELECT',
      'DESCRIBE SELECT value FROM hkquantitytypeidentifierheartrate'
    ],
    [
      'SUMMARIZE',
      'SUMMARIZE SELECT value FROM hkquantitytypeidentifierheartrate'
    ],
    ['SHOW', 'SHOW hkquantitytypeidentifierheartrate'],
    ['TABLE', 'TABLE hkquantitytypeidentifierheartrate'],
    ['VALUES', 'VALUES (1), (2)'],
    [
      'mixed case, comments, whitespace, and a trailing semicolon',
      '  \nSeLeCt /* compatibility */ COUNT(*) FROM hkquantitytypeidentifierheartrate;  \n'
    ]
  ];

  for (const [label, query] of compatibilityCorpus) {
    test(`accepts ${label}`, async () => {
      const result = await tool.execute({ query });
      expect(result.rowCount).toBeGreaterThanOrEqual(1);
    });
  }

  // String literals, comments, aliases, and identifiers containing policy
  // words are not restricted function calls and must remain accepted.
  const falsePositivesFixed: Array<[string, string]> = [
    ['a literal containing DDL', "SELECT 'drop table users' AS note"],
    ['a literal containing a restricted function', "SELECT 'enable_logging write_log query' AS note"],
    ['a predicate containing "please reset"', "SELECT 1 WHERE 'please reset' = 'please reset'"],
    ['a restricted name in a comment', 'SELECT 1 /* disable_logging query */'],
    ['DDL and a restricted name in an alias', 'SELECT 1 AS "drop table write_log"'],
    ['an updated_at identifier', 'WITH metadata(updated_at) AS (VALUES (42)) SELECT updated_at FROM metadata'],
    ['the mathematical log function', 'SELECT log(10)'],
    ['the range function', 'SELECT * FROM range(3)'],
    [
      'query_table relation indirection',
      "SELECT COUNT(*) FROM query_table('hkquantitytypeidentifierheartrate')"
    ]
  ];

  for (const [label, query] of falsePositivesFixed) {
    test(`accepts ${label}`, async () => {
      const result = await tool.execute({ query });
      expect(result.rowCount).toBeGreaterThanOrEqual(1);
    });
  }
});

describe('HealthQueryTool cold table references', () => {
  const heart = 'HKQuantityTypeIdentifierHeartRate';
  const hrv = `${heart}VariabilitySDNN`;

  let dir: string;
  let coldDb: HealthDataDB;
  let catalog: FileCatalog;
  let tables: TableLoader;
  let queries: HealthQueryTool;

  beforeEach(async () => {
    dir = mkdtempSync(join(testRoot, 'siblings-'));
    writeCsv(dir, `${hrv}.csv`, 'startDate,unit,value', ['2020-01-01 12:00:00 +0000,ms,56']);
    writeCsv(dir, `${heart}.csv`, 'unit,value', ['count/min,60']);
    catalog = new FileCatalog(dir, defaultRegistry());
    await catalog.initialize();
    coldDb = new HealthDataDB({ dataDir: dir, maxMemoryMB: 512 });
    await coldDb.initialize();
    tables = new TableLoader(coldDb, catalog);
    queries = new HealthQueryTool(coldDb, new QueryCache(1), tables);
  });

  afterEach(async () => {
    await coldDb.close();
  });

  const steps = 'HKQuantityTypeIdentifierStepCount';
  const shadow = `WITH ${steps} AS (SELECT 7 AS shadow)`;

  test('direct SHOW targets the cold physical table; query forms describe the same-name CTE', async () => {
    writeCsv(dir, `${steps}.csv`, 'startDate,unit,value', ['2020-01-01 12:00:00 +0000,count,350']);
    await catalog.initialize();
    for (const prefix of ['DESCRIBE', 'SHOW TABLE']) {
      const query = `${shadow} SELECT column_name FROM (${prefix} ${steps})`;
      expect((await queries.execute({ query })).rows).toEqual([['shadow']]);
      expect(catalog.getLoadedTables()).toEqual([]);
    }
    const query = `${shadow} SELECT column_name FROM (SHOW ${steps})`;
    expect((await queries.execute({ query })).rows).toContainEqual(['value']);
    expect(catalog.getLoadedTables()).toEqual([steps.toLowerCase()]);
    for (const source of [`main.${steps}`, `query_table('memory.main.${steps}')`]) {
      await tables.unloadTable(steps.toLowerCase());
      const result = await queries.execute({ query: `${shadow} SELECT value FROM ${source}` });
      expect(result.rows).toEqual([[350]]);
      expect(catalog.getLoadedTables()).toEqual([steps.toLowerCase()]);
    }
  });

  test('query_table with a main prefix uses the CTE, not a malformed same-name CSV', async () => {
    writeCsv(dir, `${steps}.csv`, 'unit,value', ['count,350']);
    await catalog.initialize();
    for (const argument of [
      `'main.${steps}'`, `'"main"."${steps}"'`, `main.${steps}`, `['MAIN."${steps}"']`,
      `CASE WHEN 'true'::BOOLEAN THEN 'main.${steps}' ELSE '${heart}' END`
    ]) {
      const query = `${shadow} FROM query_table(${argument})`;
      expect((await queries.execute({ query })).rows).toEqual([[7]]);
      expect(catalog.getLoadedTables()).toEqual([]);
    }
  });

  test('targeted metadata filters discover cold tables without loading other names', async () => {
    const name = hrv.toLowerCase();
    const cases: Array<[string, number]> = [
      [`SELECT column_name FROM information_schema.columns WHERE table_name = '${name}'`, 4],
      [`SELECT table_name FROM duckdb_tables() WHERE table_name = '${name}'`, 1],
      [`SELECT column_name FROM information_schema.columns c WHERE c.table_name LIKE '${name}'`, 4],
      [`FROM duckdb_tables() t WHERE t.table_name ILIKE '${hrv}'`, 1],
      [`SELECT '${heart}' FROM information_schema.tables t WHERE '${name}' = t.table_name`, 1],
      [`FROM duckdb_columns c WHERE lower(c.table_name) IN ('${name}', 'absent')
        AND column_name <> '${heart}'`, 4]
    ];
    for (const [query, count] of cases) {
      expect((await queries.execute({ query })).rowCount).toBe(count);
      expect(catalog.getLoadedTables()).toEqual([name]);
      await tables.unloadTable(name);
    }
    await queries.execute({ query: `SELECT '${heart}' FROM duckdb_tables()` });
    await queries.execute({ query: `FROM duckdb_tables() WHERE table_name ILIKE '${heart}%'` });
    await queries.execute({ query: `FROM information_schema.columns WHERE table_name NOT LIKE '${heart}'` });
    await queries.execute({ query: `FROM duckdb_columns() WHERE column_name ILIKE '${heart}'` });
    await queries.execute({ query: `FROM information_schema.columns WHERE column_name = '${heart}'` });
    await queries.execute({ query: `FROM (SELECT 'x' AS table_name) WHERE table_name = '${heart}'` });
    await queries.execute({
      query: `FROM duckdb_tables() t, (SELECT 'x' AS table_name) other
              WHERE other.table_name = '${heart}' OR other.table_name ILIKE '${heart}'`
    });
    expect(catalog.getLoadedTables()).toEqual([]);
  });

  test('a computed CASE does not trigger a load for an unused sibling', async () => {
    await tables.ensureTableLoaded(hrv);
    const result = await queries.execute({
      query: `SELECT value FROM query_table(CASE WHEN 1=1 THEN '${hrv}' ELSE '${heart}' END)`
    });
    expect(result.rows).toEqual([[56]]);
    expect(catalog.getLoadedTables()).toEqual([hrv.toLowerCase()]);
  });

  for (const sibling of ['malformed', 'removed']) {
    test(`loads HRV even when the HeartRate CSV is ${sibling}`, async () => {
      if (sibling === 'removed') rmSync(join(dir, `${heart}.csv`));
      for (const query of [
        `SELECT value FROM ${hrv}`,
        `SELECT '${heart}' AS "${heart}" FROM main."${hrv}" AS ${heart} /* ${heart} */`,
        `WITH ${heart} AS (SELECT value FROM ${hrv}) SELECT * FROM ${heart}`,
        `FROM query_table('${hrv}')`,
        `FROM query_table(${hrv})`,
        `FROM query_table([${hrv}])`,
        `FROM query_table(main.${hrv})`,
        `FROM query_table(trim(' ${hrv} '))`,
        `FROM query_table(ltrim(' ${hrv}'))`,
        `FROM query_table(coalesce('${hrv}', '${heart}'))`,
        `FROM query_table(list_append([], '${hrv}'))`,
        `FROM query_table(concat('${heart}', 'VariabilitySDNN'))`,
        `FROM query_table('${hrv}' || '')`,
        `FROM query_table('${hrv}' || '' || '')`,
        `FROM query_table('${heart}' || 'VariabilitySDNN')`,
        `FROM query_table(CASE WHEN TRUE THEN '${hrv}' ELSE '${heart}' END)`,
        `FROM query_table(CASE WHEN FALSE THEN '${heart}' ELSE '${hrv}' END)`,
        `FROM query_table(CASE WHEN 't'::BOOLEAN THEN '${hrv}' ELSE '${heart}' END)`,
        `FROM query_table(CASE WHEN 'true'::BOOLEAN THEN '${hrv}' ELSE '${heart}' END)`,
        `FROM query_table(CASE WHEN 'false'::BOOLEAN THEN '${heart}' ELSE '${hrv}' END)`,
        `FROM query_table(upper('${hrv}'::VARCHAR))`,
        `FROM query_table(['main."${hrv}"'])`,
        `FROM pragma_table_info('${hrv}')`,
        `SHOW ${hrv}`,
        `SUMMARIZE SELECT value FROM ${hrv}`,
        `TABLE ${hrv}`
      ]) {
        expect((await queries.execute({ query })).rowCount).toBeGreaterThan(0);
        expect(catalog.getLoadedTables()).toEqual([hrv.toLowerCase()]);
        await tables.unloadTable(hrv);
      }
      await expect(queries.execute({ query: `FROM ${heart}` })).rejects.toThrow(
        `Failed to load table ${heart.toLowerCase()}`
      );
    });
  }
});

describe('HealthQueryTool output formats', () => {
  test('keeps the last value of a repeated label without overwriting explicit aliases', async () => {
    const query = `SELECT 1 AS x, 2 AS x, 3 AS "x:1"`;
    expect(await tool.execute({ query })).toMatchObject({ columns: ['x', 'x:1'], rows: [[2, 3]] });
    expect(await tool.execute({ query, format: 'csv' })).toBe('x,x:1\n2,3');
  });

  test('preserves MAP and fixed ARRAY display strings and renders infinite dates as empty CSV fields', async () => {
    const query = `SELECT MAP(['a','b'], ['a b','x,y']) AS m, [1,NULL,3]::INT[3] AS a,
      TIMESTAMP '-infinity' AS t, TIME_NS '01:02:03.123456789' AS clock`;
    const values = ["{a=a b, b='x,y'}", '[1, NULL, 3]', null, '01:02:03.123456789'];
    expect((await tool.execute({ query })).rows).toEqual([values]);
    expect(await tool.execute({ query, format: 'csv' })).toBe(
      `m,a,t,clock\n"{a=a b, b='x,y'}","[1, NULL, 3]",,01:02:03.123456789`
    );
  });

  test('matches legacy composite wire text, including unquoted fixed ARRAY elements', async () => {
    const query = String.raw`SELECT ['a,b','NULL',NULL,'','o''brien','a\b']::VARCHAR[6] AS fixed,
      MAP(['k'], [['raw','NULL',NULL,'a\b','c\,d']]) AS lists,
      MAP(['k'], [{'a': 'x,y', 'b': 'text'}]) AS structs,
      MAP(['k'], [row('a''b', 1::DOUBLE)]) AS tuples`;
    const values = [
      String.raw`[a,b, NULL, NULL, , o'brien, a\b]`, String.raw`{k=[raw, 'NULL', NULL, a\b, 'c\\,d']}`,
      "{k={'a': 'x,y', 'b': text}}", String.raw`{k=('a\'b', 1.0)}`
    ];
    expect((await tool.execute({ query })).rows).toEqual([values]);
    expect(await tool.execute({ query, format: 'csv' })).toBe(`fixed,lists,structs,tuples\n"${values.join('","')}"`);
  });

  test('returns nested VARIANT as display text in both JSON and CSV', async () => {
    const query = `SELECT {'a': [1, 2], 'b': 'text', 'c': 'a,b'}::VARIANT AS v, 123::VARIANT AS n`;
    const text = "{'a': [1, 2], 'b': text, 'c': 'a,b'}";
    expect((await tool.execute({ query })).rows).toEqual([[text, '123']]);
    expect(await tool.execute({ query, format: 'csv' })).toBe(`v,n\n"${text}",123`);
  });

  test('formats dates as ISO strings and leaves SQL text unchanged', async () => {
    const result = await tool.execute({
      query: `SELECT TIMESTAMP '2026-07-27 00:30:00.123' AS sample,
        DATE '2026-07-27' AS day, '2026-07-27 00:30:00 -0400' AS source_text,
        NULL::TIMESTAMP AS missing`,
      format: 'csv'
    });
    expect(result).toBe('sample,day,source_text,missing\n2026-07-27T00:30:00.123Z,2026-07-27T00:00:00.000Z,2026-07-27 00:30:00 -0400,');
  });

  test('separates CSV rows with real newlines and quotes composite values', async () => {
    const result = await tool.execute({
      query: "SELECT 'a,b' AS label, [1, 2] AS values",
      format: 'csv'
    });

    expect(result).toBe('label,values\n"a,b","1,2"');
  });

  test('doubles embedded quotes and quotes fields containing line breaks', async () => {
    const result = await tool.execute({
      query: `SELECT 'say "hi"' AS quoted, 'line1' || chr(10) || 'line2' AS multiline`,
      format: 'csv'
    });

    expect(result).toBe('quoted,multiline\n"say ""hi""","line1\nline2"');
  });

  test('includes non-finite numbers in summary statistics', async () => {
    const result = await tool.execute({
      query:
        "SELECT CAST('NaN' AS DOUBLE) AS nan, CAST('Infinity' AS DOUBLE) AS infinity",
      format: 'summary'
    });

    expect(Number.isNaN(result.statistics.nan.min)).toBe(true);
    expect(Number.isNaN(result.statistics.nan.max)).toBe(true);
    expect(Number.isNaN(result.statistics.nan.avg)).toBe(true);
    expect(result.statistics.nan.count).toBe(1);
    expect(result.statistics.infinity).toEqual({
      min: Infinity,
      max: Infinity,
      avg: Infinity,
      count: 1
    });
  });
});

describe('HealthDataDB query inspection', () => {
  const restrictedQueries: Array<[string, string]> = [
    ['write_log in the select list', "SELECT write_log('marker')"],
    ['write_log nested in a function argument', "SELECT concat('text', write_log('marker'))"],
    ['write_log in a filter', "SELECT 1 WHERE write_log('marker')"],
    ['write_log in a CASE expression', "SELECT CASE WHEN true THEN write_log('marker') END"],
    ['write_log in an order expression', "SELECT 1 ORDER BY write_log('marker')"],
    ['write_log in a nested subquery', "SELECT (SELECT write_log('marker'))"],
    ['write_log in a CTE', "WITH logged AS (SELECT write_log('marker')) SELECT * FROM logged"],
    ['write_log in a set-operation branch', "SELECT 1 UNION ALL SELECT write_log('marker')"],
    ['enable_logging in FROM', "SELECT * FROM enable_logging(storage := 'stdout')"],
    ['disable_logging in FROM', 'SELECT * FROM disable_logging()'],
    ['truncate_duckdb_logs in FROM', 'SELECT * FROM truncate_duckdb_logs()'],
    [
      'enable_logging in a JOIN',
      "SELECT * FROM range(1) JOIN enable_logging(storage := 'stdout') ON true"
    ],
    [
      'enable_logging in a nested FROM',
      "SELECT * FROM (SELECT * FROM enable_logging(storage := 'stdout')) nested"
    ],
    ['dynamic SQL containing write_log', "SELECT * FROM query('SELECT write_log(''marker'')')"],
    [
      'dynamic SQL containing enable_logging',
      "SELECT * FROM query('SELECT * FROM enable_logging(storage := ''stdout'')')"
    ],
    [
      'serialized SQL containing enable_logging',
      "SELECT * FROM json_execute_serialized_sql(json_serialize_sql('SELECT * FROM enable_logging(storage := ''stdout'')'))"
    ],
    [
      'serialized SQL execution',
      "SELECT * FROM json_execute_serialized_sql('{}')"
    ],
    ['uppercase spelling', "SELECT WRITE_LOG('marker')"],
    ['mixed-case spelling', "SELECT WrItE_LoG('marker')"],
    ['quoted spelling', `SELECT "write_log"('marker')`],
    ['quoted mixed-case spelling', `SELECT "WrItE_LoG"('marker')`],
    ['schema-qualified spelling', "SELECT main.write_log('marker')"]
  ];

  for (const [label, query] of restrictedQueries) {
    test(`finds ${label}`, async () => {
      await expect(db.inspectQuery(query)).resolves.toMatchObject({ status: 'restricted-function' });
    });
  }

  test('blocks serialized SQL that hides a restricted function', async () => {
    const serialized = await db.execute(
      "SELECT json_serialize_sql('SELECT * FROM enable_logging(storage := ''stdout'')') AS ast"
    );
    const ast = escapeSqlLiteral(String(serialized[0].ast));
    const query = `SELECT * FROM json_execute_serialized_sql('${ast}')`;

    await expect(db.inspectQuery(query)).resolves.toMatchObject({ status: 'restricted-function' });
    await expect(tool.execute({ query })).rejects.toThrow(
      'Query uses a restricted operational function'
    );

    const settings = await db.execute(
      "SELECT current_setting('enable_logging') AS enabled"
    );
    expect(Number(settings[0].enabled)).toBe(0);
  });

  test('distinguishes accepted and statement-shape outcomes', async () => {
    await expect(db.inspectQuery('SELECT 1')).resolves.toMatchObject({ status: 'accepted' });
    await expect(db.inspectQuery('SELECT 1; SELECT 2')).resolves.toMatchObject({ status: 'statement-rejected' });
  });

  test('collects exact, scoped relations from joins, subqueries and set operations', async () => {
    const inspection = await db.inspectQuery(`
      WITH Samples AS (FROM Samples), Daily AS (SELECT value FROM Samples)
      SELECT value FROM Daily JOIN memory.main."Steps" USING (value)
      WHERE value > (SELECT MIN(value) FROM Heart)
      UNION ALL SELECT value FROM query_table(['Steps', 'Sleep'])
    `);
    expect(inspection).toEqual({
      status: 'accepted', tables: new Set(['samples', 'steps', 'heart', 'sleep'])
    });
  });

  test('metadata patterns are not exact table references', async () => {
    const inspection = await db.inspectQuery(`
      FROM duckdb_tables() WHERE table_name LIKE 'Steps%'
        OR table_name ILIKE 'Steps_' OR table_name NOT ILIKE 'Other'
    `);
    expect(inspection).toEqual({ status: 'accepted', tables: new Set() });
  });

  test('recursive and nested CTE names stay local; qualified names bypass CTEs', async () => {
    const inspection = await db.inspectQuery(`
      WITH RECURSIVE Series(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM Series WHERE n<2),
        Metric AS (SELECT n FROM Series)
      SELECT * FROM Metric, main.Metric, (WITH X AS (FROM Metric) FROM X) nested, X
    `);
    expect(inspection).toEqual({ status: 'accepted', tables: new Set(['metric', 'x']) });
  });

  test('discovery never binds a computed query_table argument', async () => {
    await db.run('CREATE SEQUENCE discovery_check START 1');
    const inspection = await db.inspectQuery(
      "FROM query_table(CASE WHEN nextval('discovery_check') = 1 THEN 'Steps' ELSE 'Heart' END)"
    );
    expect(inspection).toEqual({ status: 'accepted', tables: new Set() });
    expect(await db.execute("SELECT nextval('discovery_check') AS n")).toEqual([{ n: 1n }]);
  });

  test('SHOW only discovers the targeted local table', async () => {
    for (const sql of ['SHOW Heart', 'SHOW main.Heart', 'SHOW memory.main.Heart']) {
      expect(await db.inspectQuery(sql)).toEqual({ status: 'accepted', tables: new Set(['heart']) });
    }
    for (const sql of ['SHOW other.Heart', 'SHOW TABLES', 'SHOW ALL TABLES']) {
      expect(await db.inspectQuery(sql)).toEqual({ status: 'accepted', tables: new Set() });
    }
  });

  test('maps parser errors to validator infrastructure failure', async () => {
    const conn = await db.getConnection();
    const run = spyOn(conn, 'run').mockRejectedValue(new Error('parser unavailable'));
    try {
      await expect(db.inspectQuery('SELECT 1')).resolves.toEqual({ status: 'validator-failure' });
      expect(run).toHaveBeenCalledWith('SELECT json_serialize_sql(?::VARCHAR) AS ast', ['SELECT 1']);
    } finally {
      run.mockRestore();
    }
  });

  test('maps missing and malformed serialized ASTs to validator infrastructure failure', async () => {
    const select = {
      type: 'SELECT_NODE', cte_map: { map: [] }, select_list: [{ class: 'STAR' }], from_table: { type: 'EMPTY' }
    };
    const malformedAsts = [
      undefined, '{not-json', '{"error":false}',
      '{"statements":[{}]}', '{"error":"false","statements":[{}]}', '{"error":false,"statements":[{}]}',
      '{"error":false,"statements":[{"node":{"type":"SELECT_NODE"}}]}',
      '{"error":false,"statements":[{"node":{"type":"UNKNOWN_NODE","cte_map":{"map":[]}}}]}',
      ...[
        { ...select, from_table: {
          type: 'TABLE_FUNCTION', function: { class: 'FUNCTION', function_name: 'query_table', children: [] }
        } },
        { ...select, select_list: [] },
        { ...select, select_list: [{ class: 'CONSTANT', literal: { kind: 'STRING' } }] },
        { ...select, select_list: [{ class: 'FUNCTION', function_name: 'concat', arguments: [{}] }] },
        { ...select, select_list: [{ class: 'FUNCTION', function_name: 123, arguments: [] }] },
        { ...select, from_table: { type: 'SHOW_REF', show_type: 'SHOW', table_name: 'Steps' } },
        { type: 'SET_OPERATION_NODE', cte_map: { map: [] }, children: [] }
      ].map(node => JSON.stringify({ error: false, statements: [{ node }] }))
    ];
    const conn = await db.getConnection();
    const reader = await conn.run('SELECT 1');
    const run = spyOn(conn, 'run').mockResolvedValue(reader);
    const read = spyOn(reader, 'getRowObjectsJS');
    try {
      for (const ast of malformedAsts) {
        read.mockResolvedValueOnce(ast === undefined ? [] : [{ ast }]);
        await expect(db.inspectQuery('SELECT 1')).resolves.toEqual({ status: 'validator-failure' });
      }
      expect(read).toHaveBeenCalledTimes(malformedAsts.length);
    } finally {
      read.mockRestore();
      run.mockRestore();
      reader.closeSync();
    }
  });
});

describe('HealthQueryTool rejected queries', () => {
  const STATEMENT_REJECTION = 'Only one DuckDB SELECT-family statement is allowed';
  const RESTRICTED_REJECTION = 'Query uses a restricted operational function';
  const VALIDATOR_FAILURE = 'Query validation is unavailable';

  async function expectStatementRejectedBeforeDownstream(query: string): Promise<void> {
    const downstreamCalls: string[] = [];
    const trackingDb = {
      inspectQuery: (candidate: string) => db.inspectQuery(candidate),
      execute: async () => {
        downstreamCalls.push('execute');
        return [];
      }
    } as unknown as HealthDataDB;
    const trackingLoader = {
      ensureTablesForQuery: async () => {
        downstreamCalls.push('load');
      }
    } as unknown as TableLoader;
    const trackingCache = {
      getOrExecute: async (_query: string, executor: () => Promise<unknown>) => {
        downstreamCalls.push('cache');
        return executor();
      }
    } as unknown as QueryCache;
    const trackingTool = new HealthQueryTool(trackingDb, trackingCache, trackingLoader);

    await expect(trackingTool.execute({ query })).rejects.toThrow(STATEMENT_REJECTION);
    expect(downstreamCalls).toEqual([]);
  }

  const rejected: Array<[string, string]> = [
    ['CREATE', 'CREATE TABLE rejected_create(value INTEGER)'],
    ['ALTER', 'ALTER TABLE hkquantitytypeidentifierheartrate ADD COLUMN rejected INTEGER'],
    ['DROP', 'DROP TABLE hkquantitytypeidentifierheartrate'],
    ['INSERT', 'INSERT INTO hkquantitytypeidentifierheartrate VALUES (1)'],
    ['UPDATE', 'UPDATE hkquantitytypeidentifierheartrate SET value = 0'],
    ['DELETE', 'DELETE FROM hkquantitytypeidentifierheartrate'],
    ['COPY', "COPY (SELECT 1) TO 'leak.csv'"],
    ['ATTACH', "ATTACH '/tmp/x.db'"],
    ['INSTALL', 'INSTALL httpfs'],
    ['LOAD', 'LOAD icu'],
    ['SET', "SET max_temp_directory_size = '10GB'"],
    ['RESET', 'RESET memory_limit'],
    ['PRAGMA', 'PRAGMA database_list'],
    ['a second statement after a SELECT', 'SELECT 1; PRAGMA database_list'],
    ['two SELECT statements', 'SELECT 1; SELECT 2'],
    ['empty input', ''],
    ['whitespace only', '   '],
    ['comments only', '-- no statement\n/* still no statement */'],
    ['malformed input', 'SELECT FROM']
  ];

  for (const [label, query] of rejected) {
    test(`rejects ${label} before downstream work`, async () => {
      await expectStatementRejectedBeforeDownstream(query);
    });
  }

  test('allows direct in-dataDir COPY but rejects it through the tool without creating a file', async () => {
    const outputPath = join(dataDir, 'copy-layer-control.csv');
    const escapedOutputPath = escapeSqlLiteral(outputPath);
    const copy = `COPY (SELECT 'engine-direct-success' AS marker) TO '${escapedOutputPath}'`;

    try {
      await expect(db.execute(copy)).resolves.toBeDefined();
      expect(existsSync(outputPath)).toBe(true);

      rmSync(outputPath);
      await expect(tool.execute({ query: copy })).rejects.toThrow(STATEMENT_REJECTION);
      expect(existsSync(outputPath)).toBe(false);
    } finally {
      rmSync(outputPath, { force: true });
    }
  });

  test('rejects lowercase and comment-obfuscated forms (parser, not substring)', async () => {
    await expect(tool.execute({ query: "copy (select 1) to 'x'" })).rejects.toThrow(STATEMENT_REJECTION);
    await expect(
      tool.execute({ query: 'SELECT 1 -- inline\n; DROP TABLE hkquantitytypeidentifierheartrate' })
    ).rejects.toThrow(STATEMENT_REJECTION);
  });

  test('accepts a comment inside a single SELECT', async () => {
    const result = await tool.execute({
      query: 'SELECT /* leading comment */ COUNT(*) FROM hkquantitytypeidentifierheartrate'
    });
    expect(result.rowCount).toBe(1);
  });

  test('rejects restricted functions before loading, caching, or execution', async () => {
    const downstreamCalls: string[] = [];
    const originalEnsureTables = loader.ensureTablesForQuery.bind(loader);
    const originalGetOrExecute = cache.getOrExecute.bind(cache);
    const originalExecute = db.execute.bind(db);
    loader.ensureTablesForQuery = (async () => {
      downstreamCalls.push('load');
    }) as typeof loader.ensureTablesForQuery;
    cache.getOrExecute = (async () => {
      downstreamCalls.push('cache');
      throw new Error('cache should not run');
    }) as typeof cache.getOrExecute;
    db.execute = (async () => {
      downstreamCalls.push('execute');
      return [];
    }) as typeof db.execute;

    try {
      await expect(tool.execute({ query: "SELECT write_log('marker')" })).rejects.toThrow(
        RESTRICTED_REJECTION
      );
      expect(downstreamCalls).toEqual([]);
    } finally {
      loader.ensureTablesForQuery = originalEnsureTables;
      cache.getOrExecute = originalGetOrExecute;
      db.execute = originalExecute;
    }
  });

  test('reports validator infrastructure failure distinctly and stops downstream work', async () => {
    const downstreamCalls: string[] = [];
    const originalInspectQuery = db.inspectQuery.bind(db);
    const originalEnsureTables = loader.ensureTablesForQuery.bind(loader);
    const originalGetOrExecute = cache.getOrExecute.bind(cache);
    const originalExecute = db.execute.bind(db);
    db.inspectQuery = async () => ({ status: 'validator-failure' });
    loader.ensureTablesForQuery = (async () => {
      downstreamCalls.push('load');
    }) as typeof loader.ensureTablesForQuery;
    cache.getOrExecute = (async () => {
      downstreamCalls.push('cache');
      throw new Error('cache should not run');
    }) as typeof cache.getOrExecute;
    db.execute = (async () => {
      downstreamCalls.push('execute');
      return [];
    }) as typeof db.execute;

    try {
      await expect(tool.execute({ query: 'SELECT 1' })).rejects.toThrow(VALIDATOR_FAILURE);
      expect(downstreamCalls).toEqual([]);
    } finally {
      db.inspectQuery = originalInspectQuery;
      loader.ensureTablesForQuery = originalEnsureTables;
      cache.getOrExecute = originalGetOrExecute;
      db.execute = originalExecute;
    }
  });

  test('awaits accepted inspection completion before loading, cache lookup, or execution', async () => {
    const order: string[] = [];
    let resolveInspection!: (inspection: QueryInspection) => void;
    const inspection = new Promise<QueryInspection>((resolve) => {
      resolveInspection = resolve;
    });
    const orderingDb = {
      inspectQuery: async () => {
        order.push('inspection-started');
        return inspection;
      },
      execute: async () => {
        order.push('execute');
        return [{ value: 1 }];
      }
    } as unknown as HealthDataDB;
    const orderingLoader = {
      generation: 0,
      ensureTablesForQuery: async () => {
        order.push('load');
      }
    } as unknown as TableLoader;
    const orderingCache = new QueryCache(1);
    const originalGetOrExecute = orderingCache.getOrExecute.bind(orderingCache);
    orderingCache.getOrExecute = (async (query, executor, source, params) => {
      order.push('cache');
      return originalGetOrExecute(query, executor, source, params);
    }) as typeof orderingCache.getOrExecute;
    const orderingTool = new HealthQueryTool(orderingDb, orderingCache, orderingLoader);

    const pending = orderingTool.execute({ query: 'SELECT 1 AS validation_order_control' });
    expect(order).toEqual(['inspection-started']);

    resolveInspection({ status: 'accepted', tables: new Set() });
    await expect(pending).resolves.toMatchObject({ rowCount: 1 });
    expect(order).toEqual(['inspection-started', 'load', 'cache', 'execute']);
  });
});
