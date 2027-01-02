// These DuckDB table functions take a relation name rather than a FROM
// reference. Inspect literal names (including query_table lists), never
// execute expressions to discover their values.
const NAMED_TABLE_FUNCTIONS = new Set([
  'query_table', 'pragma_table_info', 'pragma_storage_info', 'pragma_show', 'duckdb_table_sample'
]);

// DuckDB 2 serializes functions as named arguments. Operators such as
// IN and COALESCE still use children. An incompatible shape must fail closed.
function functionArgs(node: any): any[] {
  return node.arguments.map((arg: any) => {
    if (!arg.expression?.class) throw new Error('Invalid function argument');
    return arg.expression;
  });
}

// Casts and case changes around names can be peeled off for case-insensitive
// matching. Never run the expression, or treat arbitrary inputs as names.
function unwrapName(node: any): any {
  if (node?.class === 'CAST') return unwrapName(node.child);
  const fn = node?.function_name?.toLowerCase();
  if (fn === 'lower' || fn === 'upper') return unwrapName(functionArgs(node)[0]);
  return node;
}

function literalString(node: any): string | undefined {
  if (node?.class === 'CONSTANT' && node.literal.kind === 'STRING') {
    return node.literal.text;
  }
  return undefined;
}

// Only use complete names. Collecting every string under a table function
// would also pick up concat prefixes, fallbacks, and inactive CASE arms.
function staticName(node: any): string | undefined {
  const fn = node?.function_name?.toLowerCase();
  if (fn === '||' || fn === 'concat') {
    const parts = functionArgs(node).map(staticName);
    return parts.includes(undefined) ? undefined : parts.join('');
  }
  if (node?.type === 'OPERATOR_COALESCE') return literalString(node.children[0]);
  if (fn === 'trim' || fn === 'ltrim' || fn === 'rtrim') {
    const args = functionArgs(node);
    if (args.length !== 1) return undefined;
    const value = literalString(args[0]);
    if (fn === 'trim') return value?.trim();
    if (fn === 'ltrim') return value?.trimStart();
    if (fn === 'rtrim') return value?.trimEnd();
  }
  return literalString(node);
}

function relationNames(argument: any): string[] {
  const node = unwrapName(argument);
  // DuckDB also accepts bare identifiers in relation-name arguments.
  if (node?.class === 'COLUMN_REF') return [node.column_names.join('.')];
  const fn = node?.function_name?.toLowerCase();
  if (fn === 'list_value' || fn === 'list_append') return functionArgs(node).flatMap(relationNames);
  if (node?.class === 'CASE') {
    // Only inspect literal booleans, never guess at an inactive branch.
    for (const check of node.case_checks) {
      const condition = check.when_expr;
      if (condition.literal?.kind === 'BOOLEAN') {
        if (condition.literal.text === 'true') return relationNames(check.then_expr);
        if (condition.literal.text === 'false') continue;
      }
      if (!['BOOL', 'BOOLEAN', 'LOGICAL'].includes(condition.type_expr?.type_name?.toUpperCase())) return [];
      const value = literalString(condition.child)?.toLowerCase();
      if (value === 't' || value === 'true') return relationNames(check.then_expr);
      if (value !== 'f' && value !== 'false') return [];
    }
    return relationNames(node.else_expr);
  }
  const name = staticName(node);
  return name === undefined ? [] : [name];
}

// A cold metadata lookup would otherwise report (and cache) an empty result.
// Limit discovery to table_name filters on metadata sources in this SELECT.
function metadataAliases(from: any, scope: ReadonlySet<string>): string[] {
  if (from?.type === 'JOIN') {
    return [...metadataAliases(from.left, scope), ...metadataAliases(from.right, scope)];
  }
  const name = (from?.table_name ?? from?.function?.function_name)?.toLowerCase();
  const schema = from?.schema_name?.toLowerCase();
  if (!schema && from?.type === 'BASE_TABLE' && scope.has(name)) return [];
  if ((schema === 'information_schema' && ['columns', 'tables'].includes(name)) ||
      ['duckdb_tables', 'duckdb_columns'].includes(name)) {
    return [from.alias?.toLowerCase() || name];
  }
  return [];
}

function metadataNames(filter: any, aliases: string[]): string[] {
  function isTableName(expr: any): boolean {
    // In a join, a qualified table_name must belong to a metadata source,
    // not a same-named column from a different relation.
    const parts = unwrapName(expr)?.column_names;
    return parts?.at(-1)?.toLowerCase() === 'table_name' &&
      (parts.length === 1 || aliases.includes(parts.at(-2).toLowerCase()));
  }

  if (filter.class === 'CONJUNCTION') {
    return filter.children.flatMap((child: any) => metadataNames(child, aliases));
  }
  // DuckDB serializes LIKE and ILIKE as ~~ and ~~*. A literal pattern
  // without SQL wildcards denotes one name; never expand a wildcard scan.
  if (filter.function_name === '~~' || filter.function_name === '~~*') {
    const [column, pattern] = functionArgs(filter);
    const name = literalString(unwrapName(pattern));
    return isTableName(column) && name && !/[%_]/.test(name) ? [name.toLowerCase()] : [];
  }
  let values: any[] = [];
  if (filter.type === 'COMPARE_EQUAL') {
    if (isTableName(filter.left)) values = [filter.right];
    else if (isTableName(filter.right)) values = [filter.left];
  } else if (filter.type === 'COMPARE_IN' && isTableName(filter.children[0])) {
    values = filter.children.slice(1);
  }
  return values.flatMap(value => literalString(unwrapName(value))?.toLowerCase() ?? []);
}

// Walk DuckDB's json_serialize_sql tree only after statement and function
// checks. BASE_TABLE includes CTE references; a qualified name bypasses CTEs.
export function referencedTables(statement: any): ReadonlySet<string> {
  const tables = new Set<string>();

  function add(name: string, qualifier: string): void {
    // Imported tables live in the in-memory database's default schema.
    if (['', 'main', 'memory', 'memory.main'].includes(qualifier)) tables.add(name);
  }

  function visit(node: any, scope: Set<string>): void {
    if (!(node instanceof Object)) return;

    // Fail closed on incompatible serializer shapes instead of silently
    // accepting a query with missing function names or table references.
    if (node.type === 'SELECT_NODE' &&
        (!Array.isArray(node.select_list) || !node.select_list.length || !node.from_table?.type)) {
      throw new Error('Invalid SELECT node');
    }
    if (node.type === 'SET_OPERATION_NODE' && (!Array.isArray(node.children) || node.children.length < 2)) {
      throw new Error('Invalid set operation');
    }
    if (node.literal?.kind === 'STRING' && node.literal.text !== String(node.literal.text)) {
      throw new Error('Invalid string literal');
    }
    if (node.type === 'SHOW_REF' && node.query !== null && !node.query?.type) {
      throw new Error('Invalid SHOW query');
    }
    if (node.class === 'FUNCTION' || node.class === 'WINDOW') {
      if (!node.function_name) throw new Error('Missing function name');
      functionArgs(node);
    }

    if (node.cte_map?.map.length) {
      // Each definition can see earlier CTEs, but can still read a physical
      // table with its own name. Only the recursive arm sees itself.
      scope = new Set(scope);
      for (const cte of node.cte_map.map) {
        visit(cte.value, scope);
        scope.add(cte.key.toLowerCase());
      }
    }

    if (node.type === 'SELECT_NODE' && node.where_clause) {
      const aliases = metadataAliases(node.from_table, scope);
      if (aliases.length) {
        for (const name of metadataNames(node.where_clause, aliases)) tables.add(name);
      }
    }
    // In DuckDB 2 a direct SHOW X looks up a physical table even under a
    // CTE named X. DESCRIBE X and SHOW TABLE X have a nested BASE_TABLE
    // instead, so normal CTE shadowing applies when visiting that query.
    if (node.type === 'BASE_TABLE' ||
        (node.type === 'SHOW_REF' && node.show_type === 'SHOW' && node.query === null)) {
      const qualifier = [node.catalog_name, node.schema_name].filter(Boolean).join('.');
      const name = node.table_name.toLowerCase();
      if (node.type === 'SHOW_REF' || qualifier || !scope.has(name)) add(name, qualifier.toLowerCase());
    }
    if (node.type === 'TABLE_FUNCTION') {
      const fn = node.function.function_name.toLowerCase();
      if (NAMED_TABLE_FUNCTIONS.has(fn)) {
        for (const literal of relationNames(functionArgs(node.function)[0])) {
          const parts = literal.toLowerCase().split('.').map(part => part.replace(/^"(.*)"$/, '$1'));
          const name = parts.pop()!;
          const qualifier = parts.join('.');
          // query_table('main.X') can bind CTE X, unlike FROM main.X or
          // query_table('memory.main.X'). Check each list entry separately.
          if (fn === 'query_table' && (!qualifier || qualifier === 'main') && scope.has(name)) continue;
          add(name, qualifier);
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
