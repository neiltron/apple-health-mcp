import {
  DuckDBArrayValue, DuckDBDateValue, DuckDBIntervalValue, DuckDBListValue, DuckDBMapValue,
  DuckDBStructValue, DuckDBTupleValue, DuckDBUnionValue, DuckDBVariantValue,
  DuckDBTimestampMillisecondsValue, DuckDBTimestampNanosecondsValue, DuckDBTimestampSecondsValue,
  DuckDBTimestampTZNanosecondsValue, DuckDBTimestampTZValue, DuckDBTimestampValue,
  DuckDBTypeId, JSDuckDBValueConverter,
  type DuckDBResult, type DuckDBType, type DuckDBValue, type DuckDBValueConverter, type JS
} from '@duckdb/node-api';

// The legacy binding returned Invalid Date (JSON null) outside the JS range.
// Return null directly so that CSV formatting doesn't throw on toISOString().
function dateOrNull(millis: number): Date | null {
  const date = new Date(millis);
  return Number.isNaN(date.getTime()) ? null : date;
}

function quotePart(text: string): string {
  return `'${text.replace(/['\\]/g, '\\$&')}'`;
}

// Reproduce the legacy binding's text for display-only types. Quote scalar
// parts of a composite, never the entire nested list, map, struct or tuple.
function display(value: DuckDBValue, type?: DuckDBType, nested = false): string {
  if (value === null) return 'NULL';
  if (value instanceof DuckDBVariantValue) return display(value.value, value.type, nested);
  if (value instanceof DuckDBUnionValue) {
    const member = type?.typeId === DuckDBTypeId.UNION ? type.memberTypeForTag(value.tag) : undefined;
    return display(value.value, member, nested);
  }
  if (value instanceof DuckDBArrayValue || value instanceof DuckDBListValue) {
    const item = type?.typeId === DuckDBTypeId.ARRAY || type?.typeId === DuckDBTypeId.LIST ? type.valueType : undefined;
    // Legacy fixed ARRAY display, unlike LIST, did not quote scalar elements.
    const quote = value instanceof DuckDBListValue;
    return `[${value.items.map(v => display(v, item, quote)).join(', ')}]`;
  }
  if (value instanceof DuckDBMapValue && type?.typeId === DuckDBTypeId.MAP) {
    const entries = value.entries.map(({ key, value }) =>
      `${display(key, type.keyType, true)}=${display(value, type.valueType, true)}`);
    return `{${entries.join(', ')}}`;
  }
  if (value instanceof DuckDBTupleValue && type?.typeId === DuckDBTypeId.STRUCT) {
    return `(${value.items.map((v, i) => display(v, type.entryTypes[i], true)).join(', ')})`;
  }
  if (value instanceof DuckDBStructValue && type?.typeId === DuckDBTypeId.STRUCT) {
    const fields = type.entryNames.map((name, i) =>
      `${quotePart(name)}: ${display(value.entries[name], type.entryTypes[i], true)}`);
    return `{${fields.join(', ')}}`;
  }
  const text = scalarText(value, type);
  return nested && (!text || /^null$|^\s|\s$|["'(),:=[\]{}]/i.test(text)) ? quotePart(text) : text;
}

function scalarText(value: DuckDBValue, type?: DuckDBType): string {
  // Neo's TIMESTAMPTZ.toString uses the host's current offset. Format the
  // same epoch value in UTC without changing process-wide driver settings.
  if (value instanceof DuckDBTimestampTZValue && value.isFinite) {
    return `${new DuckDBTimestampValue(value.micros)}+00`;
  }
  if (value instanceof DuckDBTimestampTZNanosecondsValue && value.isFinite) {
    return `${new DuckDBTimestampNanosecondsValue(value.nanos)}+00`;
  }
  if (type?.typeId === DuckDBTypeId.DOUBLE || type?.typeId === DuckDBTypeId.FLOAT) {
    if (Number.isNaN(value)) return 'nan';
    if (value === Infinity) return 'inf';
    if (value === -Infinity) return '-inf';
    if (Object.is(value, -0)) return '-0.0';
    if (Number.isInteger(value) && !String(value).includes('e')) return `${value}.0`;
  }
  return String(value);
}

// Keep the MCP result types, including in LIST and named STRUCT fields.
// The legacy driver truncated sub-millisecond timestamps toward zero.
const resultValue: DuckDBValueConverter<JS> = (value, type, convert) => {
  if (value === null) return null;
  if (value instanceof DuckDBTimestampValue || value instanceof DuckDBTimestampTZValue) {
    return dateOrNull(Number(value.micros / 1000n));
  }
  if (value instanceof DuckDBTimestampNanosecondsValue || value instanceof DuckDBTimestampTZNanosecondsValue) {
    return value.isFinite ? dateOrNull(Number(value.nanos / 1000000n)) : null;
  }
  if (value instanceof DuckDBTimestampMillisecondsValue) return dateOrNull(Number(value.millis));
  if (value instanceof DuckDBTimestampSecondsValue) return dateOrNull(Number(value.seconds) * 1000);
  if (value instanceof DuckDBDateValue) return dateOrNull(value.days * 86400000);
  if (value instanceof DuckDBIntervalValue) {
    return { months: value.months, days: value.days, micros: Number(value.micros) };
  }
  switch (type.typeId) {
    case DuckDBTypeId.TIME:
    case DuckDBTypeId.TIME_NS:
    case DuckDBTypeId.TIME_TZ:
    case DuckDBTypeId.BIT:
    case DuckDBTypeId.BIGNUM:
    case DuckDBTypeId.UNION:
    case DuckDBTypeId.VARIANT:
    case DuckDBTypeId.MAP:
    case DuckDBTypeId.ARRAY:
      return display(value, type);
  }
  return JSDuckDBValueConverter(value, type, convert);
};

// Neo assigns struct entries to a plain object before invoking our converter.
// A field named __proto__ is already lost at that point, even inside a list
// or a display-only MAP. Check the declared types before reading any rows.
function checkStructFields(type: DuckDBType): void {
  switch (type.typeId) {
    case DuckDBTypeId.STRUCT:
      if (type.entryNames.includes('__proto__')) {
        throw new Error('Cannot return a STRUCT field named __proto__; rename it or use CAST AS VARCHAR');
      }
      type.entryTypes.forEach(checkStructFields);
      break;
    case DuckDBTypeId.UNION:
      type.memberTypes.forEach(checkStructFields);
      break;
    case DuckDBTypeId.MAP:
      checkStructFields(type.keyType);
      checkStructFields(type.valueType);
      break;
    case DuckDBTypeId.LIST:
    case DuckDBTypeId.ARRAY:
      checkStructFields(type.valueType);
      break;
  }
}

export async function readRows(result: DuckDBResult) {
  result.columnTypes().forEach(checkStructFields);
  const names = result.columnNames();
  // Preserve the existing join/CSV contract: identical labels occupy one
  // column, with the last value. Neo would invent suffixes like x:1, which
  // can also collide with a real alias. Use own properties for all labels.
  if (new Set(names).size !== names.length || names.includes('__proto__')) {
    const rows = [];
    for await (const batch of result.yieldConvertedRows(resultValue)) {
      for (const row of batch) rows.push(Object.fromEntries(names.map((name, i) => [name, row[i]])));
    }
    return rows;
  }
  return result.convertRowObjects(resultValue);
}
