import type { Employee, Sector, Shift, ShiftAssignment, TimeEntry } from "../domain/types.ts";
import type { SyntheticConfig } from "./config.ts";
import type { Random } from "./random.ts";
import { parseDate, parseTime, shiftDurationMinutes, validateConfig } from "./config.ts";
import { createRandom } from "./random.ts";

/**
 * What was injected into one assignment. Minutes are relative to the plan and 0
 * means "not injected"; ordinary jitter is not recorded. Values describe what
 * happened even if the matching punch is missing.
 */
export type GroundTruth = {
  assignmentId: string;
  absent: boolean;
  lateMinutes: number;
  earlyLeaveMinutes: number;
  overtimeMinutes: number;
  missingIn: boolean;
  missingOut: boolean;
  duplicatedEntry: TimeEntry["type"] | null;
};

export type Dataset = {
  sectors: Sector[];
  employees: Employee[];
  shifts: Shift[];
  assignments: ShiftAssignment[];
  timeEntries: TimeEntry[];
  groundTruth: GroundTruth[];
};

type Punch = Omit<TimeEntry, "id">;
type EmployeePlan = { employee: Employee; shift: Shift; cycleOffset: number };

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const FIRST_NAMES = [
  "Ana", "Bruno", "Carla", "Diego", "Elena", "Fabio", "Gloria", "Hugo", "Irene", "Javier",
  "Karina", "Lucas", "Marta", "Nicolas", "Olivia", "Pablo", "Rosa", "Sergio", "Teresa", "Victor",
];
const LAST_NAMES = [
  "Acosta", "Benitez", "Castro", "Duarte", "Escobar", "Fuentes", "Gimenez", "Herrera", "Ibarra", "Juarez",
  "Klein", "Luna", "Medina", "Navarro", "Ortega", "Paredes", "Quiroga", "Rojas", "Silva", "Torres",
];

const formatId = (prefix: string, index: number, width: number): string =>
  `${prefix}-${String(index + 1).padStart(width, "0")}`;

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function generateDataset(config: SyntheticConfig): Dataset {
  validateConfig(config);

  const random = createRandom(config.seed);
  const plans = planEmployees(config);
  const assignments = planAssignments(config, plans);
  const punches: Punch[] = [];
  const groundTruth: GroundTruth[] = [];

  for (const assignment of assignments) {
    const outcome = simulateAssignment(assignment, config, random);
    punches.push(...outcome.punches);
    groundTruth.push(outcome.truth);
  }

  punches.sort(
    (a, b) =>
      compare(a.occurredAt, b.occurredAt) || compare(a.employeeId, b.employeeId) || compare(a.type, b.type),
  );

  return {
    sectors: structuredClone(config.sectors),
    employees: plans.map((plan) => plan.employee),
    shifts: structuredClone(config.shifts),
    assignments,
    timeEntries: punches.map((punch, index) => ({ id: formatId("TE", index, 6), ...punch })),
    groundTruth,
  };
}

/** Fills every sector/shift team in turn, spreading days off inside each team. */
function planEmployees(config: SyntheticConfig): EmployeePlan[] {
  const { sectors, shifts } = config;
  const teamCount = sectors.length * shifts.length;
  const cycle = config.workDays + config.daysOff;

  return Array.from({ length: config.employeeCount }, (_, index) => {
    const team = index % teamCount;
    const positionInTeam = Math.floor(index / teamCount);
    const firstName = FIRST_NAMES[index % FIRST_NAMES.length];
    const lastName = LAST_NAMES[(index * 7 + Math.floor(index / FIRST_NAMES.length)) % LAST_NAMES.length];

    return {
      employee: {
        id: formatId("EMP", index, 3),
        name: `${firstName} ${lastName}`,
        sectorId: sectors[team % sectors.length].id,
      },
      shift: shifts[Math.floor(team / sectors.length)],
      cycleOffset: (team + positionInTeam * config.daysOff) % cycle,
    };
  });
}

function planAssignments(config: SyntheticConfig, plans: EmployeePlan[]): ShiftAssignment[] {
  const firstDay = parseDate(config.startDate);
  const cycle = config.workDays + config.daysOff;
  const assignments: ShiftAssignment[] = [];

  for (let day = 0; day < config.days; day++) {
    const localMidnight = firstDay + day * DAY_MS;
    for (const { employee, shift, cycleOffset } of plans) {
      if ((day + cycleOffset) % cycle >= config.workDays) continue;

      const startsAt = localMidnight + (parseTime(shift.startTime) - config.utcOffsetMinutes) * MINUTE_MS;
      const endsAt = startsAt + shiftDurationMinutes(shift) * MINUTE_MS;
      assignments.push({
        id: formatId("SA", assignments.length, 6),
        employeeId: employee.id,
        shiftId: shift.id,
        date: new Date(localMidnight).toISOString().slice(0, 10),
        startsAt: new Date(startsAt).toISOString(),
        endsAt: new Date(endsAt).toISOString(),
      });
    }
  }
  return assignments;
}

function simulateAssignment(
  assignment: ShiftAssignment,
  config: SyntheticConfig,
  random: Random,
): { punches: Punch[]; truth: GroundTruth } {
  const { probabilities, minutes } = config;

  // Always draw every value, so changing one rate does not reshuffle the rest.
  const roll = {
    absence: random.next(),
    late: random.next(),
    departure: random.next(),
    missing: random.next(),
    duplicate: random.next(),
    duplicateIn: random.next() < 0.5,
  };
  const drawn = {
    arrivalJitter: random.integer(minutes.arrivalJitter.min, minutes.arrivalJitter.max),
    departureJitter: random.integer(minutes.departureJitter.min, minutes.departureJitter.max),
    lateness: random.integer(minutes.lateness.min, minutes.lateness.max),
    earlyLeave: random.integer(minutes.earlyLeave.min, minutes.earlyLeave.max),
    overtime: random.integer(minutes.overtime.min, minutes.overtime.max),
    duplicateGap: random.integer(minutes.duplicateGap.min, minutes.duplicateGap.max),
  };

  const truth: GroundTruth = {
    assignmentId: assignment.id,
    absent: roll.absence < probabilities.absence,
    lateMinutes: 0,
    earlyLeaveMinutes: 0,
    overtimeMinutes: 0,
    missingIn: false,
    missingOut: false,
    duplicatedEntry: null,
  };
  if (truth.absent) return { punches: [], truth };

  // One roll per pair keeps early leave/overtime and missing IN/OUT mutually exclusive.
  if (roll.late < probabilities.lateArrival) truth.lateMinutes = drawn.lateness;
  if (roll.departure < probabilities.earlyLeave) truth.earlyLeaveMinutes = drawn.earlyLeave;
  else if (roll.departure < probabilities.earlyLeave + probabilities.overtime) truth.overtimeMinutes = drawn.overtime;
  if (roll.missing < probabilities.missingIn) truth.missingIn = true;
  else if (roll.missing < probabilities.missingIn + probabilities.missingOut) truth.missingOut = true;
  if (roll.duplicate < probabilities.duplicatePunch) {
    truth.duplicatedEntry = truth.missingOut || (!truth.missingIn && roll.duplicateIn) ? "IN" : "OUT";
  }

  const arrival = truth.lateMinutes || drawn.arrivalJitter;
  const departure = truth.overtimeMinutes || -truth.earlyLeaveMinutes || drawn.departureJitter;
  const punches: Punch[] = [];

  const punch = (type: TimeEntry["type"], plannedAt: string, offsetMinutes: number): void => {
    const offsets = [offsetMinutes];
    if (truth.duplicatedEntry === type) offsets.push(offsetMinutes + drawn.duplicateGap);
    for (const offset of offsets) {
      punches.push({
        employeeId: assignment.employeeId,
        type,
        occurredAt: new Date(Date.parse(plannedAt) + offset * MINUTE_MS).toISOString(),
        source: config.source,
      });
    }
  };
  if (!truth.missingIn) punch("IN", assignment.startsAt, arrival);
  if (!truth.missingOut) punch("OUT", assignment.endsAt, departure);

  return { punches, truth };
}
