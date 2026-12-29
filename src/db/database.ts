import duckdb from 'duckdb';
import type { Database, Connection } from 'duckdb';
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
function inspectSerializedQuery(serialized: any): QueryInspection {
  let restricted = false;
  try {
    const ast = JSON.parse(String(serialized), (key, value) => {
      if (key === 'function_name' && RESTRICTED_QUERY_FUNCTIONS.has(String(value).toLowerCase())) {
        restricted = true;
      }
      return value;
    });
    if (ast?.error === true) return { status: 'statement-rejected' };
    if (ast?.error !== false || !Array.isArray(ast?.statements)) return { status: 'validator-failure' };
    if (ast.statements.length !== 1) return { status: 'statement-rejected' };
    if (restricted) return { status: 'restricted-function' };
    const root = ast.statements[0]?.node;
    if (!root?.type) return { status: 'validator-failure' };
    return { status: 'accepted', tables: referencedTables(root) };
  } catch {
    return { status: 'validator-failure' };
  }
}

export class HealthDataDB {
  private db: Database;
  private connections: Map<string, Connection> = new Map();
  private dataDir: string;
  private maxMemoryMB: number;

  constructor(config: HealthDataConfig) {
    this.dataDir = config.dataDir;
    // A two-year multi-table export holds roughly 1 GiB resident in DuckDB,
    // so 2048MB leaves headroom for loading full history. MAX_MEMORY_MB
    // remains the user override.
    this.maxMemoryMB = config.maxMemoryMB ?? 2048;
    
    this.db = new duckdb.Database(':memory:');
  }
  
  async initialize(): Promise<void> {
    return new Promise((resolve, reject) => {
      // Limit file access to the health data directory. Also disable external
      // access and lock these settings. The data directory stays readable and
      // writable so the importer can read CSV files. DuckDB can still load a
      // bundled extension. The query check rejects top-level COPY and LOAD.
      // lock_configuration must be the final statement.
      //
      // Zero temporary capacity keeps health rows in memory. A load that does
      // not fit fails loudly instead of spilling personal data to disk.
      // DuckDB rejects an empty path, so an unset data directory allows none.
      const allowed = this.dataDir ? `'${escapeSqlLiteral(this.dataDir)}'` : '';
      this.db.run(`
        SET memory_limit = '${this.maxMemoryMB}MB';
        SET threads = 4;
        SET max_temp_directory_size = '0 bytes';
        SET allowed_directories = [${allowed}];
        SET enable_external_access = false;
        SET lock_configuration = true;
      `, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }
  
  async getConnection(sessionId: string = 'default'): Promise<Connection> {
    if (!this.connections.has(sessionId)) {
      const conn = this.db.connect();
      this.connections.set(sessionId, conn);
    }
    return this.connections.get(sessionId)!;
  }
  
  async releaseConnection(sessionId: string): Promise<void> {
    const conn = this.connections.get(sessionId);
    if (conn) {
      conn.close();
      this.connections.delete(sessionId);
    }
  }
  
  async execute(query: string, sessionId?: string): Promise<any[]> {
    const conn = await this.getConnection(sessionId);

    return new Promise((resolve, reject) => {
      conn.all(query, (err, result) => {
        if (err) reject(err);
        else resolve(result);
      });
    });
  }

  // DuckDB's serializer provides statement-family/count classification and an
  // AST to inspect; it does not prove semantic read-only behavior. Keep the
  // policy narrow by scanning exact function_name fields for logging and SQL
  // execution functions. The validator receives query text as a bound VARCHAR.
  async inspectQuery(query: string, sessionId?: string): Promise<QueryInspection> {
    const conn = await this.getConnection(sessionId);
    return new Promise((resolve) => {
      conn.all('SELECT json_serialize_sql(?::VARCHAR) AS ast', query, (err, result) => {
        resolve(err ? { status: 'validator-failure' } : inspectSerializedQuery(result?.[0]?.ast));
      });
    });
  }
  
  async run(query: string, sessionId?: string): Promise<void> {
    const conn = await this.getConnection(sessionId);
    
    return new Promise((resolve, reject) => {
      conn.run(query, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }
  
  async close(): Promise<void> {
    for (const [sessionId] of this.connections) {
      await this.releaseConnection(sessionId);
    }
    
    return new Promise((resolve) => {
      this.db.close(() => resolve());
    });
  }
}