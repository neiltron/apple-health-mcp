import {
  DuckDBArrayValue, DuckDBDateValue, DuckDBIntervalValue, DuckDBMapValue,
  DuckDBTimestampMillisecondsValue, DuckDBTimestampNanosecondsValue, DuckDBTimestampSecondsValue,
  DuckDBTimestampTZNanosecondsValue, DuckDBTimestampTZValue, DuckDBTimestampValue,
  DuckDBTypeId, JSDuckDBValueConverter,
  type DuckDBResult, type DuckDBValue, type DuckDBValueConverter, type JS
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

export async function readRows(result: DuckDBResult) {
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
