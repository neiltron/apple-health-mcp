import { QueryCache } from './core/cache';
import { MemoryManager } from './core/memory';
import { PendingWork } from './core/pending-work';
import { FileCatalog, readTablesResource } from './db/catalog';
import { HealthDataDB } from './db/database';
import { TableLoader } from './db/loader';
import { defaultRegistry } from './importers';
import { HealthQueryTool } from './tools/health-query';
import { HealthReportTool } from './tools/health-report';
import { HealthSchemaTool } from './tools/health-schema';
import type { HealthDataConfig } from './types';

export { InvalidReportPeriodError } from './tools/health-report';

export interface HealthConfig extends HealthDataConfig {
  cacheSize?: number;
  onCatalogWarning?: (warning: { kind: 'empty' } | { kind: 'unreadable'; message: string }) => void;
}

export interface HealthSession {
  schema: HealthSchemaTool['execute'];
  tables: () => ReturnType<typeof readTablesResource>;
  query: HealthQueryTool['execute'];
  report: HealthReportTool['execute'];
}

// A missing or unreadable export is not fatal. Both schema and tables can
// refresh the catalog if files appear later in the same directory.
async function scan(catalog: FileCatalog, warn: HealthConfig['onCatalogWarning']) {
  try {
    await catalog.initialize();
  } catch (error) {
    warn?.({ kind: 'unreadable', message: error instanceof Error ? error.message : String(error) });
    return;
  }
  if (catalog.getAllTables().length === 0) warn?.({ kind: 'empty' });
}

// One isolated database per call. Keep use pending for the lifetime of the
// caller; once it settles, finish started work but reject new operations.
export async function withHealth<T>(
  { dataDir, maxMemoryMB, cacheSize, onCatalogWarning }: HealthConfig,
  use: (health: HealthSession) => Promise<T>
): Promise<T> {
  const db = new HealthDataDB({ dataDir, maxMemoryMB });
  try {
    await db.initialize();
    const catalog = new FileCatalog(dataDir, defaultRegistry());
    await scan(catalog, onCatalogWarning);
    const loader = new TableLoader(db, catalog);
    const cache = new QueryCache(cacheSize);
    const memory = new MemoryManager(db, catalog, loader, maxMemoryMB);
    const schema = new HealthSchemaTool(db, catalog, loader);
    const query = new HealthQueryTool(db, cache, loader);
    const report = new HealthReportTool(db, cache, catalog, loader);

    const operations = new PendingWork();
    let closed = false;
    function run<R>(operation: () => Promise<R>): Promise<R> {
      if (closed) return Promise.reject(new Error('Health session is closed'));
      return operations.track(operation());
    }

    try {
      memory.startMonitoring();
      return await use({
        schema: () => run(() => schema.execute()),
        tables: () => run(() => readTablesResource(catalog)),
        query: args => run(() => query.execute(args)),
        report: args => run(() => report.execute(args))
      });
    } finally {
      closed = true;
      await Promise.all([memory.stopMonitoring(), operations.drain()]);
      await loader.drainQueryLoads();
    }
  } finally {
    await db.close();
  }
}
