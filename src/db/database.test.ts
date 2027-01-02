import { describe, test, expect, spyOn, beforeAll, afterAll } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HealthDataDB } from './database';
import { escapeSqlLiteral } from '../utils';

const MAX_MEMORY_MB = 512;

let db: HealthDataDB;

beforeAll(async () => {
  db = new HealthDataDB({ dataDir: '/nonexistent', maxMemoryMB: MAX_MEMORY_MB });
  await db.initialize();
});

afterAll(async () => {
  await db.close();
});

test('preserves clock time, interval, nested and numeric result types', async () => {
  const rows = await db.execute(`SELECT
    TIME '05:06:07.123456' AS clock, TIMETZ '03:30:00+02' AS zoned,
    INTERVAL '1 month 2 days 3 seconds' AS duration, [TIME '02:03:00', NULL] AS times,
    1234567890123456789::BIGINT AS n, 123.456::DECIMAL(9,3) AS amount,
    '101'::BIT AS bits, {'sample': TIMESTAMP '2020-01-01 04:00:00.123456'} AS nested`);
  expect(rows).toEqual([{
    clock: '05:06:07.123456', zoned: '03:30:00+02',
    duration: { months: 1, days: 2, micros: 3000000 }, times: ['02:03:00', null],
    n: 1234567890123456789n, amount: 123.456, bits: '101',
    nested: { sample: new Date('2020-01-01T04:00:00.123Z') }
  }]);
});

test('rejects lossy STRUCT field conversion but keeps top-level aliases and explicit casts', async () => {
  for (const expr of [
    `{'__proto__': 1}`, `{'outer': [{'__proto__': {'a': 2}}]}`, `MAP(['a'], [{'__proto__': 1}])`
  ]) {
    await expect(db.execute(`SELECT ${expr} AS sample`)).rejects.toThrow('STRUCT field named __proto__');
  }
  expect(await db.execute(`SELECT 1 AS "__proto__", CAST({'__proto__': 2} AS VARCHAR) AS s`))
    .toEqual([{ ['__proto__']: 1, s: "{'__proto__': 2}" }]);
});

describe('HealthDataDB connections', () => {
  test('duplicate initialization cannot replace the database or split named connections', async () => {
    const once = new HealthDataDB({ dataDir: '' });
    try {
      const first = once.initialize();
      await expect(once.initialize()).rejects.toThrow('initialization already started');
      await first;
      await once.run('CREATE TABLE shared AS SELECT 7 AS n', 'named');
      await expect(once.initialize()).rejects.toThrow('initialization already started');
      expect(await once.execute('FROM shared')).toEqual([{ n: 7 }]);
      expect(await once.execute('FROM shared', 'named')).toEqual([{ n: 7 }]);
    } finally {
      await once.close();
    }
  });

  test('concurrent first use shares one locked connection and keeps each result separate', async () => {
    const id = 'concurrent';
    const connections = await Promise.all(Array.from({ length: 10 }, () => db.getConnection(id)));
    expect(new Set(connections).size).toBe(1);
    await Promise.all(connections.map(async (_, i) => {
      const [inspection, rows] = await Promise.all([
        db.inspectQuery(`FROM query_table('Table${i}')`, id),
        db.execute(`SELECT ${i} AS n, current_setting('lock_configuration') AS locked`, id)
      ]);
      expect(inspection).toEqual({ status: 'accepted', tables: new Set([`table${i}`]) });
      expect(rows).toEqual([{ n: i, locked: true }]);
    }));
    await db.releaseConnection(id);
    expect(await db.getConnection(id)).not.toBe(connections[0]);
  });

  test('shutdown releases other connections even if one close reports a failure', async () => {
    const local = new HealthDataDB({ dataDir: '' });
    await local.initialize();
    const first = await local.getConnection();
    const second = await local.getConnection('second');
    const close = first.closeSync.bind(first);
    const failed = spyOn(first, 'closeSync').mockImplementationOnce(() => {
      close();
      throw new Error('close failed');
    });
    const released = spyOn(second, 'closeSync');
    try {
      await expect(local.close()).rejects.toThrow('close failed');
      expect(released).toHaveBeenCalledTimes(1);
    } finally {
      failed.mockRestore();
      released.mockRestore();
      await local.close();
    }
  });

  test('a failed result read still closes the native result', async () => {
    const conn = await db.getConnection();
    const result = await conn.run('SELECT 1');
    const run = spyOn(conn, 'run').mockResolvedValueOnce(result);
    const close = spyOn(result, 'closeSync');
    const fetch = spyOn(result, 'fetchChunk').mockRejectedValueOnce(new Error('read failed'));
    try {
      await expect(db.execute('SELECT 1')).rejects.toThrow('read failed');
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      fetch.mockRestore();
      close.mockRestore();
      run.mockRestore();
      result.closeSync();
    }
  });
});

describe('HealthDataDB settings', () => {
  test('gives the temporary directory zero capacity so health rows cannot spill to disk', async () => {
    const result = await db.execute(
      `SELECT current_setting('max_temp_directory_size') as max_temp_directory_size`
    );
    expect(String(result[0].max_temp_directory_size)).toBe('0 bytes');
  });

  test('no implicit working-directory access when no export is connected', async () => {
    const unconfigured = new HealthDataDB({ dataDir: '' });
    try {
      await unconfigured.initialize();
      const locked = await unconfigured.execute(`SELECT
        current_setting('allowed_directories') AS dirs,
        current_setting('temp_directory') AS temp,
        current_setting('lock_configuration') AS locked,
        current_setting('enable_external_access') AS external_access`, 'another');
      expect(locked).toEqual([{ dirs: [], temp: '', locked: true, external_access: false }]);
    } finally {
      await unconfigured.close();
    }
  });

  test('applies the configured memory limit', async () => {
    const result = await db.execute(
      `SELECT current_setting('memory_limit') as memory_limit`
    );
    // DuckDB reports the limit in MiB, slightly below the requested MB value.
    const limitMiB = parseFloat(String(result[0].memory_limit));
    expect(limitMiB).toBeGreaterThan(MAX_MEMORY_MB * 0.9);
    expect(limitMiB).toBeLessThanOrEqual(MAX_MEMORY_MB);
  });

  test('defaults the memory limit to 2048MB', async () => {
    const defaultDb = new HealthDataDB({ dataDir: '/nonexistent' });
    await defaultDb.initialize();
    try {
      const result = await defaultDb.execute(
        `SELECT current_setting('memory_limit') as memory_limit`
      );
      // DuckDB renders 2048MB as "1.9 GiB".
      const setting = String(result[0].memory_limit);
      expect(setting.endsWith('GiB')).toBe(true);
      expect(parseFloat(setting)).toBeGreaterThanOrEqual(1.9);
      expect(parseFloat(setting)).toBeLessThanOrEqual(2.0);
    } finally {
      await defaultDb.close();
    }
  });

  test('locks configuration so later queries cannot loosen engine guardrails', async () => {
    await expect(db.execute(`SET memory_limit = '64MB'`)).rejects.toThrow();
  });
});

describe('HealthDataDB engine query guardrails', () => {
  let boundaryRoot: string;
  let boundaryDir: string;
  let outsideTextPath: string;
  let outsideCsvPath: string;
  let outsideDatabasePath: string;
  let boundaryDb: HealthDataDB;

  beforeAll(async () => {
    boundaryRoot = mkdtempSync(join(tmpdir(), 'health-boundary-'));
    boundaryDir = join(boundaryRoot, 'data');
    mkdirSync(boundaryDir);
    writeFileSync(join(boundaryDir, 'inside.csv'), 'a\n1\n2\n');

    // These siblings are known to exist and be readable. A failed query must
    // therefore reflect the configured engine permission settings, not ENOENT
    // or an unrelated CSV/parser failure.
    outsideTextPath = join(boundaryRoot, 'known-readable.txt');
    outsideCsvPath = join(boundaryRoot, 'known-readable.csv');
    outsideDatabasePath = join(boundaryRoot, 'known-readable.duckdb');
    writeFileSync(outsideTextPath, 'known readable fixture\n');
    writeFileSync(outsideCsvPath, 'value\n1\n');
    writeFileSync(outsideDatabasePath, 'known readable fixture\n');

    boundaryDb = new HealthDataDB({ dataDir: boundaryDir, maxMemoryMB: MAX_MEMORY_MB });
    await boundaryDb.initialize();
  });

  afterAll(async () => {
    await boundaryDb.close();
    rmSync(boundaryRoot, { recursive: true, force: true });
  });

  async function permissionErrorFor(query: string): Promise<Error> {
    const error = await boundaryDb.execute(query).then(
      () => null,
      (caught: Error) => caught
    );
    expect(error).not.toBeNull();
    expect(error!.message).toContain('Permission Error');
    expect(error!.message).toContain('file system operations are disabled by configuration');
    return error!;
  }

  test('reads a CSV inside the data directory (the loader path stays open)', async () => {
    const inside = escapeSqlLiteral(join(boundaryDir, 'inside.csv'));
    const result = await boundaryDb.execute(
      `SELECT COUNT(*) as count FROM read_csv('${inside}')`
    );
    expect(Number(result[0].count)).toBe(2);
  });

  const deniedReads: Array<[string, () => string, () => string]> = [
    [
      'read_text',
      () => `SELECT * FROM read_text('${escapeSqlLiteral(outsideTextPath)}')`,
      () => outsideTextPath
    ],
    [
      'read_csv',
      () => `SELECT * FROM read_csv('${escapeSqlLiteral(outsideCsvPath)}')`,
      () => outsideCsvPath
    ],
    [
      'glob',
      () => `SELECT * FROM glob('${escapeSqlLiteral(boundaryRoot)}/*.csv')`,
      () => `${boundaryRoot}/*.csv`
    ],
    [
      'URL read_csv',
      () => "SELECT * FROM read_csv('https://example.com/known.csv')",
      () => 'https://example.com/known.csv'
    ]
  ];

  for (const [label, queryForTest, deniedTarget] of deniedReads) {
    test(`denies ${label} outside dataDir with the configured permission error`, async () => {
      const error = await permissionErrorFor(queryForTest());
      expect(error.message).toContain(deniedTarget());
    });
  }

  test('denies COPY to an absolute path outside dataDir at the engine', async () => {
    const outputPath = join(boundaryRoot, 'outside-copy.csv');
    const error = await permissionErrorFor(
      `COPY (SELECT 1) TO '${escapeSqlLiteral(outputPath)}'`
    );
    expect(error.message).toContain(outputPath);
  });

  test('denies ATTACH of a known existing file outside dataDir at the engine', async () => {
    const error = await permissionErrorFor(
      `ATTACH '${escapeSqlLiteral(outsideDatabasePath)}'`
    );
    expect(error.message).toContain(outsideDatabasePath);
  });

  test('blocks installing an extension', async () => {
    const error = await permissionErrorFor(`INSTALL httpfs`);
    expect(error.message).toContain('Cannot access directory');
  });

  // LOAD of an already-bundled extension is NOT blocked at the engine (only
  // INSTALL needs external access). The validator layer stops it because LOAD
  // is not a SELECT; this test pins the engine-layer behavior so the doc's
  // narrower claim stays honest.
  test('does not block LOAD of a bundled extension at the engine', async () => {
    await expect(boundaryDb.execute(`LOAD icu`)).resolves.toBeDefined();
  });
});

describe('HealthDataDB with a quote in the data directory', () => {
  let quotedDir: string;
  let quotedDb: HealthDataDB;

  beforeAll(async () => {
    // A directory name containing a single quote must not break out of the
    // allowed_directories SQL literal or corrupt the surrounding SET batch.
    quotedDir = mkdtempSync(join(tmpdir(), "health-o'brien-"));
    writeFileSync(join(quotedDir, 'inside.csv'), 'a\n1\n');
    quotedDb = new HealthDataDB({ dataDir: quotedDir, maxMemoryMB: MAX_MEMORY_MB });
    await quotedDb.initialize();
  });

  afterAll(async () => {
    await quotedDb.close();
    rmSync(quotedDir, { recursive: true, force: true });
  });

  test('still constrains outside file access and locks configuration', async () => {
    const inside = escapeSqlLiteral(join(quotedDir, 'inside.csv'));
    const result = await quotedDb.execute(`SELECT COUNT(*) as count FROM read_csv('${inside}')`);
    expect(Number(result[0].count)).toBe(1);
    await expect(quotedDb.execute(`SELECT * FROM read_text('/etc/hosts')`)).rejects.toThrow();
    await expect(quotedDb.execute(`SET memory_limit = '64MB'`)).rejects.toThrow();
  });
});
