import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

// HealthSave CSV dialect, as ExportEngine.csvLine writes it: LF line endings,
// no `sep=` line, the ISO 8601 stamp split into day, clock and zone columns,
// and seven trailing medication columns that are empty for other metrics.
export const HEALTHSAVE_HEADER =
  'Date,Metric,Value,Unit,Source,Date (YYYY-MM-DD),Time (HH:MM:SS),Time Zone,' +
  'Medication Name,Medication Status,Dose Quantity,Scheduled Dose Quantity,' +
  'Medication Unit,Scheduled Date,Medication Concept ID';

// The UTC form of the app's stamp (the `Z` time zone mode).
export function formatStamp(date: Date): string {
  return `${date.toISOString().slice(0, 19)}Z`;
}

export interface HealthSaveRow {
  // ISO 8601 stamp such as 2026-09-05T14:03:00+03:00 or 2026-09-05T11:03:00Z.
  date: string;
  metric: string;
  // Swift's Double description, e.g. "72.0".
  value: string;
  unit: string;
  source: string;
  // The seven medication columns, already escaped, joined by commas.
  medication?: string;
}

// The app's csvEscape: quote a field that holds a comma, quote or line break,
// and prefix a leading = + - @ with an apostrophe.
export function escapeField(field: string): string {
  const safe = /^[=+@\-\t\r]/.test(field) ? `'${field}` : field;
  return /[,"\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function splitStamp(date: string) {
  const offset = date.slice(19);
  return {
    day: date.slice(0, 10),
    clock: date.slice(11, 19),
    zone: `UTC${offset === 'Z' ? '+00:00' : offset}`
  };
}

export function healthSaveLine(row: HealthSaveRow): string {
  const { day, clock, zone } = splitStamp(row.date);
  const medication = row.medication ?? ',,,,,,';
  return [
    row.date,
    escapeField(row.metric),
    row.value,
    escapeField(row.unit),
    escapeField(row.source),
    day,
    clock,
    zone,
    medication
  ].join(',');
}

export function writeHealthSaveCsv(dir: string, fileName: string, rows: HealthSaveRow[]): void {
  const lines = [HEALTHSAVE_HEADER, ...rows.map(healthSaveLine)];
  writeFileSync(join(dir, fileName), lines.join('\n') + '\n');
}
