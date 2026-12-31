import type { HealthDataDB } from './database';
import type { FileCatalog } from './catalog';
import type { CatalogEntry } from '../types';
import { PendingWork } from '../core/pending-work';

export class TableLoader {
  private db: HealthDataDB;
  private catalog: FileCatalog;
  private inFlight = new Map<string, Promise<void>>();
  private revision = 0;
  private readonly queryLoads = new PendingWork();

  constructor(db: HealthDataDB, catalog: FileCatalog) {
    this.db = db;
    this.catalog = catalog;
  }

  // Even a query with no known table references can observe loads and drops
  // through DuckDB metadata. There is no stable generation during either.
  get generation(): number | null {
    return this.inFlight.size === 0 ? this.revision : null;
  }

  async ensureTableLoaded(tableName: string): Promise<void> {
    const name = tableName.toLowerCase();
    // Loads and drops both change the same physical table. After either one,
    // check the current catalog entry again: a refresh can replace it mid-load.
    while (true) {
      const pending = this.inFlight.get(name);
      if (pending) {
        await pending;
        continue;
      }
      const entry = this.catalog.getEntry(name);
      if (!entry) throw new Error(`Table ${tableName} not found in catalog`);
      if (entry.loaded) {
        entry.lastAccessed = new Date();
        return;
      }
      await this.track(name, this.loadTable(name, entry));
    }
  }

  private track(name: string, operation: Promise<void>): Promise<void> {
    const pending = operation.finally(() => {
      // Failed and superseded imports can also have dropped the old table.
      this.revision++;
      this.inFlight.delete(name);
    });
    this.inFlight.set(name, pending);
    return pending;
  }

  private async loadTable(tableName: string, entry: CatalogEntry): Promise<void> {
    const importer = entry.importer;
    if (!importer) {
      throw new Error(`Table ${tableName} has no importer in the catalog`);
    }

    // A refresh may replace this path while the importer runs. Neither rows
    // nor errors from the obsolete path apply to its replacement. Returning
    // without marking it loaded lets all waiters retry the current path.
    const isCurrent = () => this.catalog.getEntry(tableName)?.path === entry.path;
    try {
      // The importer owns materialization and returns the stored row count;
      // the loader owns lifecycle state. A file with no readable rows still
      // produces an empty table and is still marked loaded, so queries return
      // zero rows instead of a missing-table error and the source is not
      // rescanned on every request.
      const rowCount = await importer.load(this.db, {
        tableName,
        path: entry.path,
        kind: entry.kind ?? 'other'
      });
      if (isCurrent()) {
        this.catalog.markLoaded(tableName, rowCount);
      }
    } catch (error) {
      // Clean up on error. There is no staging table, so the partially created
      // final table is the only thing that can be left behind.
      await this.db.run(`DROP TABLE IF EXISTS ${tableName}`);
      if (isCurrent()) {
        throw new Error(`Failed to load table ${tableName}: ${error}`);
      }
    }
  }

  async loadAllTables(): Promise<void> {
    const tables = this.catalog.getAllTables();

    for (const table of tables) {
      try {
        await this.ensureTableLoaded(table);
      } catch {
        // A single unreadable file must not stop the rest of the export.
      }
    }
  }

  async unloadTable(tableName: string): Promise<void> {
    const name = tableName.toLowerCase();
    // An eviction candidate can be stale by the time the memory monitor gets here.
    if (this.inFlight.has(name) || !this.catalog.getEntry(name)?.loaded) return;
    await this.track(name, this.dropTable(name));
  }

  private async dropTable(tableName: string): Promise<void> {
    try {
      await this.db.run(`DROP TABLE IF EXISTS ${tableName}`);
      this.catalog.markUnloaded(tableName);
    } catch {
      // Eviction is best-effort; a failed drop leaves the table queryable.
    }
  }

  // Only catalog names, never identifiers supplied directly by a query,
  // reach the importer and the loader's lifecycle SQL.
  async ensureTablesForQuery(references: ReadonlySet<string>): Promise<void> {
    const requiredTables = this.catalog.getAllTables().filter(table => references.has(table));
    await Promise.all(requiredTables.map(table => this.queryLoads.track(this.ensureTableLoaded(table))));
  }

  // Promise.all reports the first failure immediately. Other imports (including
  // any retries) can still be using DuckDB after that query has returned.
  drainQueryLoads(): Promise<void> {
    return this.queryLoads.drain();
  }
}
