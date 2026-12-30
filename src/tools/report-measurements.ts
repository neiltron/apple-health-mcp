// These expressions operate on report-local projections, not on raw CSV
// columns. Leave unknown units NULL rather than summing incompatible values.
// HealthKit distinguishes a large calorie (Cal) from a small calorie (cal).
export const KILOCALORIES = `CASE measurement_unit
  WHEN 'kcal' THEN amount
  WHEN 'Cal' THEN amount
  WHEN 'cal' THEN amount / 1000
  WHEN 'kJ' THEN amount / 4.184
  WHEN 'J' THEN amount / 4184
END`;

export const BEATS_PER_MINUTE = `CASE LOWER(measurement_unit)
  WHEN 'count/min' THEN amount
  WHEN 'bpm' THEN amount
  WHEN 'count/s' THEN amount * 60
END`;

// Callers provide an observations CTE with metric, startDate, endDate and
// either reading (daily totals) or energy_text and explicit_unit (workouts).
// Both sides of a conflict must be flagged, even across midnight. The
// running maximum catches nested intervals, and LEAD catches the earlier
// start. A single point sample is valid; coincident starts are ambiguous.
// Never partition by source: two devices can measure the same activity.
const ORDERED_OBSERVATIONS = `
  SELECT *,
    MAX(endDate) OVER (
      PARTITION BY metric ORDER BY startDate
      ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
    ) AS prior_end,
    LEAD(startDate) OVER (PARTITION BY metric ORDER BY startDate) AS next_start
  FROM observations`;

// Aggregate over ordered rows grouped by metric-day or the workout period.
export const HAS_OVERLAP = `BOOL_OR(
  prior_end > startDate OR next_start < endDate OR next_start = startDate
)`;

// Withhold an entire metric-day rather than presenting a partial sum as a
// daily total. Independent days and other metrics remain usable.
export const DAILY_TOTALS = `
  SELECT metric, DATE(startDate) AS day,
    ${HAS_OVERLAP} AS has_overlap,
    BOOL_OR(endDate IS NULL OR endDate < startDate OR reading IS NULL OR NOT isfinite(reading)) AS invalid,
    CASE WHEN NOT COALESCE(has_overlap, FALSE) AND NOT invalid THEN SUM(reading) END AS total
  FROM (${ORDERED_OBSERVATIONS})
  GROUP BY metric, day`;

// Accept a complete number and optional suffix, not the first number in an
// arbitrary string. No inferred default: a bare number needs an explicit unit.
export const WORKOUT_ENERGY = String.raw`
  SELECT *,
    regexp_extract(energy_text,
      '^([+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)\s*([a-zA-Z]*)$',
      ['quantity', 'suffix']) AS parsed,
    TRY_CAST(parsed['quantity'] AS DOUBLE) AS amount,
    CASE WHEN explicit_unit IS NULL OR parsed['suffix'] = '' OR parsed['suffix'] = explicit_unit
      THEN COALESCE(explicit_unit, parsed['suffix']) END AS measurement_unit,
    ${KILOCALORIES} AS kcal
  FROM (${ORDERED_OBSERVATIONS})`;
