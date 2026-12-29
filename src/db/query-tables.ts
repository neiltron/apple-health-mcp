// These DuckDB table functions take a relation name rather than a FROM
// reference. Inspect literal names (including query_table lists), never
// execute expressions to discover their values.
const NAMED_TABLE_FUNCTIONS = new Set([
  'query_table', 'pragma_table_info', 'pragma_storage_info', 'pragma_show', 'duckdb_table_sample'
]);

function literalNames(argument: any): string[] {
  if (argument?.class === 'CAST') return literalNames(argument.child);
  const fn = argument?.function_name?.toLowerCase();
  if (fn === 'lower' || fn === 'upper') return literalNames(argument.children[0]);
  if (fn === 'list_value') {
    return argument.children.flatMap(literalNames);
  }
  if (argument?.class === 'CONSTANT' && argument.value.type.id === 'VARCHAR' && !argument.value.is_null) {
    return [argument.value.value];
  }
  return [];
}

// Walk DuckDB's json_serialize_sql tree only after statement and function
// checks. BASE_TABLE includes CTE references; a qualified name bypasses CTEs.
export function referencedTables(statement: any): ReadonlySet<string> {
  const tables = new Set<string>();

  function add(name: string, qualifier: string, scope?: ReadonlySet<string>): void {
    if (!qualifier && scope?.has(name)) return;
    // Imported tables live in the in-memory database's default schema.
    if (['', 'main', 'memory', 'memory.main'].includes(qualifier)) tables.add(name);
  }

  function visit(node: any, scope: Set<string>): void {
    if (!(node instanceof Object)) return;

    if (node.cte_map?.map.length) {
      // Each definition can see earlier CTEs, but can still read a physical
      // table with its own name. Only the recursive arm sees itself.
      scope = new Set(scope);
      for (const cte of node.cte_map.map) {
        visit(cte.value, scope);
        scope.add(cte.key.toLowerCase());
      }
    }

    if (node.type === 'BASE_TABLE') {
      const qualifier = [node.catalog_name, node.schema_name].filter(Boolean).join('.');
      add(node.table_name.toLowerCase(), qualifier.toLowerCase(), scope);
    }
    if (node.type === 'TABLE_FUNCTION') {
      const fn = node.function.function_name.toLowerCase();
      if (NAMED_TABLE_FUNCTIONS.has(fn)) {
        for (const literal of literalNames(node.function.children[0])) {
          const parts = literal.toLowerCase().split('.').map(part => part.replace(/^"(.*)"$/, '$1'));
          const name = parts.pop()!;
          add(name, parts.join('.'), fn === 'query_table' ? scope : undefined);
        }
      }
    }

    for (const [key, child] of Object.entries(node)) {
      if (key === 'cte_map') continue;
      if (node.type === 'RECURSIVE_CTE_NODE' && key === 'right') {
        visit(child, new Set(scope).add(node.cte_name.toLowerCase()));
      } else {
        visit(child, scope);
      }
    }
  }

  visit(statement, new Set());
  return tables;
}
