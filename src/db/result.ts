import {
  DuckDBArrayValue, DuckDBDateValue, DuckDBIntervalValue, DuckDBMapValue,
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

// Keep the display-string representation for MAP and fixed ARRAY. Neo's
// default MAP conversion renders as [object Object] in CSV. These are display
// values, not a serialization format; CAST AS VARCHAR for engine formatting.
function display(value: DuckDBValue): string {
  if (value === null) return 'NULL';
  if (value instanceof DuckDBArrayValue) return `[${value.items.map(display).join(', ')}]`;
  if (value instanceof DuckDBMapValue) {
    return `{${value.entries.map(({ key, value }) => `${mapPart(key)}=${mapPart(value)}`).join(', ')}}`;
  }
  return String(value);
}

function mapPart(value: DuckDBValue): string {
  const text = display(value);
  if (value === null || value instanceof DuckDBMapValue || value instanceof DuckDBArrayValue) return text;
  if (!text || /^null$|^\s|\s$|["'(),:=[\]{}]/i.test(text)) {
    return `'${text.replace(/['\\]/g, '\\$&')}'`;
  }
  return text;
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
    case DuckDBTypeId.MAP:
    case DuckDBTypeId.ARRAY:
      return display(value);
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
