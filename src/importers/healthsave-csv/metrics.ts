import type { TableKind } from '../types';

export const SLEEP_TABLE = 'hkcategorytypeidentifiersleepanalysis';
export const WORKOUT_TABLE = 'hkworkoutactivitytype';
export const MEDICATION_TABLE = 'healthsave_medication_dose';
export const UNMAPPED_PREFIX = 'healthsave_';

// HealthSave's snake_case metric name -> HealthKit quantity identifier suffix.
// These are the quantity metrics the app's export screen can produce: the
// export chips plus the nutrition group. The names come from HealthTypes.swift
// in the app; the identifier suffixes are Apple's HKQuantityTypeIdentifier
// constants.
const QUANTITY_IDENTIFIERS = new Map<string, string>([
  ['heart_rate', 'HeartRate'],
  ['resting_heart_rate', 'RestingHeartRate'],
  ['heart_rate_variability', 'HeartRateVariabilitySDNN'],
  ['heart_rate_variability_rmssd', 'HeartRateVariabilityRMSSD'],
  ['step_count', 'StepCount'],
  ['distance_walking_running', 'DistanceWalkingRunning'],
  ['active_energy_burned', 'ActiveEnergyBurned'],
  ['basal_energy_burned', 'BasalEnergyBurned'],
  ['oxygen_saturation', 'OxygenSaturation'],
  ['blood_pressure_systolic', 'BloodPressureSystolic'],
  ['blood_pressure_diastolic', 'BloodPressureDiastolic'],
  ['blood_glucose', 'BloodGlucose'],
  ['body_mass', 'BodyMass'],
  ['body_fat_percentage', 'BodyFatPercentage'],
  ['vo2_max', 'VO2Max'],
  ['respiratory_rate', 'RespiratoryRate'],
  ['flights_climbed', 'FlightsClimbed'],
  ['wrist_temperature', 'AppleSleepingWristTemperature'],
  ['number_of_alcoholic_beverages', 'NumberOfAlcoholicBeverages'],
  ['dietary_energy_consumed', 'DietaryEnergyConsumed'],
  ['dietary_protein', 'DietaryProtein'],
  ['dietary_fat_total', 'DietaryFatTotal'],
  ['dietary_fat_saturated', 'DietaryFatSaturated'],
  ['dietary_fat_monounsaturated', 'DietaryFatMonounsaturated'],
  ['dietary_fat_polyunsaturated', 'DietaryFatPolyunsaturated'],
  ['dietary_carbohydrates', 'DietaryCarbohydrates'],
  ['dietary_sugar', 'DietarySugar'],
  ['dietary_fiber', 'DietaryFiber'],
  ['dietary_cholesterol', 'DietaryCholesterol'],
  ['dietary_sodium', 'DietarySodium'],
  ['dietary_potassium', 'DietaryPotassium'],
  ['dietary_calcium', 'DietaryCalcium'],
  ['dietary_iron', 'DietaryIron'],
  ['dietary_magnesium', 'DietaryMagnesium'],
  ['dietary_phosphorus', 'DietaryPhosphorus'],
  ['dietary_zinc', 'DietaryZinc'],
  ['dietary_manganese', 'DietaryManganese'],
  ['dietary_copper', 'DietaryCopper'],
  ['dietary_selenium', 'DietarySelenium'],
  ['dietary_chromium', 'DietaryChromium'],
  ['dietary_molybdenum', 'DietaryMolybdenum'],
  ['dietary_chloride', 'DietaryChloride'],
  ['dietary_biotin', 'DietaryBiotin'],
  ['dietary_vitamin_a', 'DietaryVitaminA'],
  ['dietary_vitamin_b6', 'DietaryVitaminB6'],
  ['dietary_vitamin_b12', 'DietaryVitaminB12'],
  ['dietary_vitamin_c', 'DietaryVitaminC'],
  ['dietary_vitamin_d', 'DietaryVitaminD'],
  ['dietary_vitamin_e', 'DietaryVitaminE'],
  ['dietary_vitamin_k', 'DietaryVitaminK'],
  ['dietary_folate', 'DietaryFolate'],
  ['dietary_niacin', 'DietaryNiacin'],
  ['dietary_pantothenic_acid', 'DietaryPantothenicAcid'],
  ['dietary_riboflavin', 'DietaryRiboflavin'],
  ['dietary_thiamin', 'DietaryThiamin'],
  ['dietary_iodine', 'DietaryIodine'],
  ['dietary_water', 'DietaryWater'],
  ['dietary_caffeine', 'DietaryCaffeine']
]);

const TABLE_PREFIX = 'hkquantitytypeidentifier';

export const QUANTITY_TABLES = new Map<string, { metric: string; identifier: string }>(
  [...QUANTITY_IDENTIFIERS].map(([metric, suffix]) => [
    TABLE_PREFIX + suffix.toLowerCase(),
    { metric, identifier: `HKQuantityTypeIdentifier${suffix}` }
  ])
);

// sleep_<stage> detail rows -> HKCategoryValueSleepAnalysis label suffix.
// sleep_total is not a stage: it is HealthSave's own deduplicated nightly
// summary, so it stays out of the sleep table (see classifyMetric).
export const SLEEP_STAGE_LABELS = new Map<string, string>([
  ['sleep_core', 'AsleepCore'],
  ['sleep_deep', 'AsleepDeep'],
  ['sleep_rem', 'AsleepREM'],
  ['sleep_asleep', 'AsleepUnspecified'],
  ['sleep_awake', 'Awake'],
  ['sleep_in_bed', 'InBed'],
  ['sleep_unknown', 'Unknown']
]);

// HealthSave writes short workout names; HealthKit's activity type names are
// longer for these. Any other name is passed through unchanged.
export const WORKOUT_TYPE_NAMES = new Map<string, string>([
  ['Strength', 'FunctionalStrengthTraining'],
  ['Weights', 'TraditionalStrengthTraining'],
  ['HIIT', 'HighIntensityIntervalTraining'],
  ['Core', 'CoreTraining'],
  ['Stairs', 'StairClimbing'],
  ['Cardio', 'MixedCardio']
]);

export const WORKOUT_DURATION = 'workout_duration';
export const WORKOUT_CALORIES = 'workout_calories';
export const WORKOUT_DISTANCE = 'workout_distance';
export const WORKOUT_ELEVATION_GAIN = 'workout_elevation_gain';
const WORKOUT_METRICS = new Set([
  WORKOUT_DURATION,
  WORKOUT_CALORIES,
  WORKOUT_DISTANCE,
  WORKOUT_ELEVATION_GAIN
]);

export interface MetricTable {
  tableName: string;
  kind: TableKind;
}

// Maps one HealthSave metric to the table it loads into. Several metrics can
// share a table (sleep stages, the workout rows, every medication). A metric
// HealthSave exports that this importer has no mapping for keeps its own
// healthsave_<metric> table with kind `other`, so nothing is dropped silently.
// A name that is not plain snake_case cannot be a safe table name and returns
// null.
export function classifyMetric(metric: string): MetricTable | null {
  const quantity = QUANTITY_IDENTIFIERS.get(metric);
  if (quantity) {
    return { tableName: TABLE_PREFIX + quantity.toLowerCase(), kind: 'quantity' };
  }
  if (SLEEP_STAGE_LABELS.has(metric)) {
    return { tableName: SLEEP_TABLE, kind: 'category' };
  }
  if (WORKOUT_METRICS.has(metric)) {
    return { tableName: WORKOUT_TABLE, kind: 'workout' };
  }
  if (metric.startsWith('medication_')) {
    return { tableName: MEDICATION_TABLE, kind: 'other' };
  }
  if (/^[a-z][a-z0-9_]*$/.test(metric)) {
    return { tableName: UNMAPPED_PREFIX + metric, kind: 'other' };
  }
  return null;
}
