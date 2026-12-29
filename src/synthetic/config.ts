import type { Sector, Shift } from "../domain/types.ts";

export type MinuteRange = { min: number; max: number };

export type SyntheticConfig = {
  seed: number;
  /** First local date, "YYYY-MM-DD". */
  startDate: string;
  days: number;
  /** Fixed offset of local time from UTC; daylight saving is not modelled. */
  utcOffsetMinutes: number;
  employeeCount: number;
  sectors: Sector[];
  shifts: Shift[];
  workDays: number;
  daysOff: number;
  /** Value of TimeEntry.source. */
  source: string;
  /** absence applies to every assignment; the others apply to attended ones. */
  probabilities: {
    absence: number;
    lateArrival: number;
    earlyLeave: number;
    overtime: number;
    missingOut: number;
    missingIn: number;
    duplicatePunch: number;
  };
  minutes: {
    /** Relative to the planned start; negative is early. */
    arrivalJitter: MinuteRange;
    /** Relative to the planned end; negative is early. */
    departureJitter: MinuteRange;
    lateness: MinuteRange;
    earlyLeave: MinuteRange;
    overtime: MinuteRange;
    duplicateGap: MinuteRange;
  };
};

// All rates and minute ranges are invented assumptions, not measurements.
export const defaultConfig: SyntheticConfig = {
  seed: 42,
  startDate: "2026-09-01",
  days: 90,
  utcOffsetMinutes: -180,
  employeeCount: 20,
  sectors: [
    { id: "warehouse", name: "Depósito", minimumCoverage: 1 },
    { id: "production", name: "Producción", minimumCoverage: 1 },
    { id: "customer-service", name: "Atención al cliente", minimumCoverage: 1 },
  ],
  shifts: [
    { id: "morning", name: "Mañana", startTime: "06:00", endTime: "14:00", toleranceMinutes: 10 },
    { id: "afternoon", name: "Tarde", startTime: "14:00", endTime: "22:00", toleranceMinutes: 10 },
    { id: "night", name: "Noche", startTime: "22:00", endTime: "06:00", toleranceMinutes: 10 },
  ],
  workDays: 5,
  daysOff: 2,
  source: "synthetic-clock",
  probabilities: {
    absence: 0.04,
    lateArrival: 0.1,
    earlyLeave: 0.03,
    overtime: 0.08,
    missingOut: 0.02,
    missingIn: 0.01,
    duplicatePunch: 0.015,
  },
  minutes: {
    arrivalJitter: { min: -10, max: 8 },
    departureJitter: { min: -3, max: 8 },
    lateness: { min: 11, max: 60 },
    earlyLeave: { min: 15, max: 120 },
    overtime: { min: 30, max: 180 },
    duplicateGap: { min: 1, max: 4 },
  },
};

const MINUTES_PER_DAY = 24 * 60;

export function parseTime(time: string): number {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!match) throw new Error(`Invalid time "${time}": expected HH:mm`);
  return Number(match[1]) * 60 + Number(match[2]);
}

/** Returns the UTC midnight of a calendar date, in epoch milliseconds. */
export function parseDate(date: string): number {
  const time = /^\d{4}-\d{2}-\d{2}$/.test(date) ? Date.parse(`${date}T00:00:00.000Z`) : NaN;
  // The round trip rejects dates such as 2026-02-30 that Date would roll over.
  if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== date) {
    throw new Error(`Invalid date "${date}": expected a real date as YYYY-MM-DD`);
  }
  return time;
}

export function shiftDurationMinutes(shift: Shift): number {
  const start = parseTime(shift.startTime);
  const end = parseTime(shift.endTime);
  return end > start ? end - start : end - start + MINUTES_PER_DAY;
}

function requireInteger(name: string, value: number, min: number, max = Number.MAX_SAFE_INTEGER): void {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    const limit = max === Number.MAX_SAFE_INTEGER ? `>= ${min}` : `between ${min} and ${max}`;
    throw new Error(`Invalid ${name} (${value}): expected an integer ${limit}`);
  }
}

function requireUniqueIds(name: string, items: { id: string }[]): void {
  if (items.length === 0) throw new Error(`Invalid ${name}: at least one is required`);
  if (new Set(items.map((item) => item.id)).size !== items.length) {
    throw new Error(`Invalid ${name}: ids must be unique`);
  }
}

export function validateConfig(config: SyntheticConfig): void {
  requireInteger("seed", config.seed, 0, 0xffffffff);
  requireInteger("days", config.days, 1);
  requireInteger("employeeCount", config.employeeCount, 1);
  requireInteger("workDays", config.workDays, 1);
  requireInteger("daysOff", config.daysOff, 0);
  requireInteger("utcOffsetMinutes", config.utcOffsetMinutes, -12 * 60, 14 * 60);
  parseDate(config.startDate);

  requireUniqueIds("sectors", config.sectors);
  requireUniqueIds("shifts", config.shifts);
  for (const sector of config.sectors) {
    requireInteger(`minimumCoverage of sector ${sector.id}`, sector.minimumCoverage, 0);
  }

  const { probabilities, minutes } = config;
  for (const [name, value] of Object.entries(probabilities)) {
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      throw new Error(`Invalid probability ${name} (${value}): expected a number between 0 and 1`);
    }
  }
  if (probabilities.earlyLeave + probabilities.overtime > 1) {
    throw new Error("Invalid probabilities: earlyLeave + overtime must not exceed 1, they are mutually exclusive");
  }
  if (probabilities.missingIn + probabilities.missingOut > 1) {
    throw new Error("Invalid probabilities: missingIn + missingOut must not exceed 1, they are mutually exclusive");
  }

  for (const [name, range] of Object.entries(minutes)) {
    requireInteger(`minutes.${name}.min`, range.min, -MINUTES_PER_DAY, MINUTES_PER_DAY);
    requireInteger(`minutes.${name}.max`, range.max, -MINUTES_PER_DAY, MINUTES_PER_DAY);
    if (range.min > range.max) {
      throw new Error(`Invalid range minutes.${name}: min (${range.min}) is greater than max (${range.max})`);
    }
  }
  requireInteger("minutes.duplicateGap.min", minutes.duplicateGap.min, 1);

  for (const shift of config.shifts) validateShift(shift, minutes);
}

function validateShift(shift: Shift, minutes: SyntheticConfig["minutes"]): void {
  const fail = (reason: string): never => {
    throw new Error(`Invalid config for shift ${shift.id}: ${reason}`);
  };

  requireInteger(`toleranceMinutes of shift ${shift.id}`, shift.toleranceMinutes, 0);
  if (parseTime(shift.startTime) === parseTime(shift.endTime)) fail("startTime and endTime must differ");

  const tolerance = shift.toleranceMinutes;
  if (minutes.arrivalJitter.max > tolerance) fail("arrivalJitter.max must stay within tolerance");
  if (minutes.departureJitter.min < -tolerance || minutes.departureJitter.max > tolerance) {
    fail("departureJitter must stay within tolerance");
  }
  for (const name of ["lateness", "earlyLeave", "overtime"] as const) {
    if (minutes[name].min <= tolerance) fail(`${name}.min must exceed tolerance`);
  }

  const duration = shiftDurationMinutes(shift);
  const latestIn = Math.max(minutes.arrivalJitter.max, minutes.lateness.max) + minutes.duplicateGap.max;
  const earliestOut = duration + Math.min(minutes.departureJitter.min, -minutes.earlyLeave.max);
  if (latestIn >= earliestOut) fail("these minute ranges could make OUT happen before or at IN");

  const latestOut = duration + Math.max(minutes.departureJitter.max, minutes.overtime.max) + minutes.duplicateGap.max;
  if (latestOut >= MINUTES_PER_DAY + minutes.arrivalJitter.min) {
    fail("these minute ranges could make OUT overlap the next day's IN");
  }
}
