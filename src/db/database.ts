import { DuckDBInstance, type DuckDBConnection, type JS } from '@duckdb/node-api';
import { readRows } from './result';
import type { HealthDataConfig } from '../types';
import { escapeSqlLiteral } from '../utils';
import { referencedTables } from './query-tables';

export type QueryInspection =
  | { status: 'accepted'; tables: ReadonlySet<string> }
  | { status: 'statement-rejected' | 'restricted-function' | 'validator-failure' };

const RESTRICTED_QUERY_FUNCTIONS = new Set([
  'enable_logging',
  'disable_logging',
  'truncate_duckdb_logs',
  'write_log',
  'query',
  'json_execute_serialized_sql'
]);

// DuckDB's serializer only emits SELECT statements, or error:true for
// anything else, so statement family is the error flag and statement count is
// the array length. The reviver checks function names in the parsed JSON.
// If JSON parsing fails, the query is rejected.
function inspectSerializedQuery(serialized: JS): QueryInspection {
  let restricted = false;
  try {
    const ast = JSON.parse(String(serialized), (key, value) => {
      if (key === 'function_name') {
        if (!value || value !== String(value)) throw new Error('Invalid function name');
        if (RESTRICTED_QUERY_FUNCTIONS.has(value.toLowerCase())) restricted = true;
      }
      return value;
    });
    if (ast?.error === true) return { status: 'statement-rejected' };
    if (ast?.error !== false || !Array.isArray(ast?.statements)) return { status: 'validator-failure' };
    if (ast.statements.length !== 1) return { status: 'statement-rejected' };
    if (restricted) return { status: 'restricted-function' };
    const root = ast.statements[0]?.node;
    if (!['SELECT_NODE', 'SET_OPERATION_NODE', 'RECURSIVE_CTE_NODE'].includes(root?.type) ||
        !Array.isArray(root.cte_map?.map)) return { status: 'validator-failure' };
    return { status: 'accepted', tables: referencedTables(root) };
  } catch {
    return { status: 'validator-failure' };
  }
}

export class HealthDataDB {
  private db: DuckDBInstance | null = null;
  private started = false;
  private connections: Map<string, Promise<DuckDBConnection>> = new Map();
  private dataDir: string;
  private maxMemoryMB: number;

  constructor(config: HealthDataConfig) {
    this.dataDir = config.dataDir;
    // A two-year multi-table export holds roughly 1 GiB resident in DuckDB,
    // so 2048MB leaves headroom for loading full history. MAX_MEMORY_MB
    // remains the user override.
    this.maxMemoryMB = config.maxMemoryMB ?? 2048;
  }

  async initialize(): Promise<void> {
    // One database per wrapper. Guard before awaiting native creation so a
    // second call can't replace the instance under existing connections.
    if (this.started) throw new Error('Database initialization already started');
    this.started = true;

    // Limit file access to the health data directory. Also disable external
    // access and lock these settings. The data directory stays readable and
    // writable so the importer can read CSV files. DuckDB can still load a
    // bundled extension. The query check rejects top-level COPY and LOAD.
    // lock_configuration must be the final statement.
    //
    // Zero temporary capacity keeps health rows in memory. A load that does
    // not fit fails loudly instead of spilling personal data to disk.
    // Disable the default .tmp directory too: DuckDB otherwise adds it to
    // allowed_directories and creates empty files under memory pressure.
    const allowed = this.dataDir ? `'${escapeSqlLiteral(this.dataDir)}'` : '';
    const db = await DuckDBInstance.create(':memory:');
    let conn: DuckDBConnection | undefined;
    try {
      conn = await db.connect();
      const result = await conn.run(`
        SET memory_limit = '${this.maxMemoryMB}MB';
        SET threads = 4;
        SET temp_directory = '';
        SET max_temp_directory_size = '0 bytes';
        SET allowed_directories = [${allowed}];
        SET enable_external_access = false;
        SET lock_configuration = true;
      `);
      result.closeSync();
      // No caller can obtain a connection until the settings are locked.
      this.db = db;
      this.connections.set('default', Promise.resolve(conn));
    } catch (error) {
      conn?.closeSync();
      db.closeSync();
      throw error;
    }
  }

  async getConnection(sessionId: string = 'default'): Promise<DuckDBConnection> {
    if (!this.db) throw new Error('Database not initialized');
    // Share the in-flight connect, not just its result, on concurrent first use.
    let connPromise = this.connections.get(sessionId);
    if (!connPromise) {
      connPromise = this.db.connect().catch(error => {
        if (this.connections.get(sessionId) === connPromise) this.connections.delete(sessionId);
        throw error;
      });
      this.connections.set(sessionId, connPromise);
    }
    return connPromise;
  }

  async releaseConnection(sessionId: string): Promise<void> {
    const connPromise = this.connections.get(sessionId);
    if (connPromise) {
      this.connections.delete(sessionId);
      const conn = await connPromise;
      conn.closeSync();
    }
  }

  async execute(query: string, sessionId?: string): Promise<any[]> {
    const conn = await this.getConnection(sessionId);
    const result = await conn.run(query);
    try {
      return await readRows(result);
    } finally {
      result.closeSync();
    }
  }

  // DuckDB's serializer provides statement-family/count classification and an
  // AST to inspect; it does not prove semantic read-only behavior. Keep the
  // policy narrow by scanning exact function_name fields for logging and SQL
  // execution functions. The validator receives query text as a bound VARCHAR.
  async inspectQuery(query: string, sessionId?: string): Promise<QueryInspection> {
    try {
      const conn = await this.getConnection(sessionId);
      const result = await conn.run(
        'SELECT json_serialize_sql(?::VARCHAR) AS ast',
        [query]
      );
      try {
        const rows = await result.getRowObjectsJS();
        if (rows.length !== 1) return { status: 'validator-failure' };
        return inspectSerializedQuery(rows[0].ast);
      } finally {
        result.closeSync();
      }
    } catch {
      return { status: 'validator-failure' };
    }
  }

  async run(query: string, sessionId?: string): Promise<void> {
    const conn = await this.getConnection(sessionId);
    const result = await conn.run(query);
    result.closeSync();
  }

  async close(): Promise<void> {
    const db = this.db;
    this.db = null;
    try {
      const releases = Array.from(this.connections.keys(), id => this.releaseConnection(id));
      const results = await Promise.allSettled(releases);
      const failure = results.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    } finally {
      db?.closeSync();
    }
  }
}
