import type { Employee, Sector, Shift, ShiftAssignment } from "./types.ts";

/**
 * Projects the plan of one date, assuming that everyone not listed as absent shows up.
 * Clock events are deliberately not an input: a projection must not see the future.
 */
export type ScenarioInput = {
  sectors: readonly Sector[];
  employees: readonly Employee[];
  shifts: readonly Shift[];
  assignments: readonly ShiftAssignment[];
  /** Local date on which the projected shifts start, "YYYY-MM-DD". */
  date: string;
  absentEmployeeIds: readonly string[];
  /** The current instant, UTC ISO 8601. Shifts that start at or before it are excluded. */
  asOf: string;
  /** Places a shift in time when nobody is planned on it that date. */
  utcOffsetMinutes: number;
};

export type SlotOutcome = "covered" | "newly-uncovered" | "already-uncovered";

export type ProjectedSlot = {
  sectorId: string;
  sectorName: string;
  shiftId: string;
  shiftName: string;
  startsAt: string;
  minimumCoverage: number;
  planned: number;
  projected: number;
  /** People above the minimum; negative when short. */
  marginBefore: number;
  marginAfter: number;
  coveredBefore: boolean;
  coveredAfter: boolean;
  /** Exactly at the minimum after the absences: one more would uncover it. */
  atLimit: boolean;
  outcome: SlotOutcome;
  people: { employeeId: string; name: string; absent: boolean }[];
};

export type AbsenceWithoutEffect = {
  employeeId: string;
  name: string;
  reason: "not-planned" | "already-started";
};

export type ScenarioResult = {
  date: string;
  asOf: string;
  /** One per projected shift and sector, by start, then sector name. */
  slots: ProjectedSlot[];
  excludedShifts: { shiftId: string; shiftName: string; startsAt: string }[];
  absencesWithoutEffect: AbsenceWithoutEffect[];
  /** Slots, except absencesApplied, which counts people. */
  totals: { newlyUncovered: number; alreadyUncovered: number; atLimit: number; absencesApplied: number };
};

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function simulateAbsences(input: ScenarioInput): ScenarioResult {
  const { date } = input;
  const now = Date.parse(input.asOf);
  if (Number.isNaN(now)) throw new Error(`Invalid asOf "${input.asOf}"`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) {
    throw new Error(`Invalid date "${date}": expected YYYY-MM-DD`);
  }

  const employeesById = new Map(input.employees.map((employee) => [employee.id, employee]));
  const absentIds = new Set(input.absentEmployeeIds);
  for (const id of absentIds) {
    if (!employeesById.has(id)) throw new Error(`Unknown employee "${id}"`);
  }

  const sectorIds = new Set(input.sectors.map((sector) => sector.id));
  const shiftIds = new Set(input.shifts.map((shift) => shift.id));
  const planned = input.assignments
    .filter((assignment) => assignment.date === date)
    .map((assignment) => {
      const employee = employeesById.get(assignment.employeeId);
      if (!employee) {
        throw new Error(`Assignment ${assignment.id} references unknown employee "${assignment.employeeId}"`);
      }
      if (!shiftIds.has(assignment.shiftId)) {
        throw new Error(`Assignment ${assignment.id} references unknown shift "${assignment.shiftId}"`);
      }
      if (!sectorIds.has(employee.sectorId)) {
        throw new Error(`Employee ${employee.id} references unknown sector "${employee.sectorId}"`);
      }
      return { assignment, employee };
    });

  const shifts = input.shifts
    .map((shift) => ({ shift, startsAt: findShiftStart(shift, input) }))
    .sort((a, b) => a.startsAt - b.startsAt || compareText(a.shift.id, b.shift.id));
  const upcoming = shifts.filter(({ startsAt }) => startsAt > now);
  const upcomingIds = new Set(upcoming.map(({ shift }) => shift.id));
  const sectors = [...input.sectors].sort((a, b) => compareText(a.name, b.name) || compareText(a.id, b.id));

  const slots = upcoming.flatMap(({ shift, startsAt }) =>
    sectors.map((sector): ProjectedSlot => {
      const people = planned
        .filter(({ assignment, employee }) => assignment.shiftId === shift.id && employee.sectorId === sector.id)
        .map(({ employee }) => ({
          employeeId: employee.id,
          name: employee.name,
          absent: absentIds.has(employee.id),
        }))
        .sort((a, b) => compareText(a.name, b.name) || compareText(a.employeeId, b.employeeId));
      const projected = people.filter((person) => !person.absent).length;
      const marginBefore = people.length - sector.minimumCoverage;
      const marginAfter = projected - sector.minimumCoverage;

      return {
        sectorId: sector.id,
        sectorName: sector.name,
        shiftId: shift.id,
        shiftName: shift.name,
        startsAt: new Date(startsAt).toISOString(),
        minimumCoverage: sector.minimumCoverage,
        planned: people.length,
        projected,
        marginBefore,
        marginAfter,
        coveredBefore: marginBefore >= 0,
        coveredAfter: marginAfter >= 0,
        atLimit: marginAfter === 0,
        outcome: marginBefore < 0 ? "already-uncovered" : marginAfter < 0 ? "newly-uncovered" : "covered",
        people,
      };
    }),
  );

  const absencesWithoutEffect: AbsenceWithoutEffect[] = [];
  for (const id of absentIds) {
    const own = planned.filter(({ employee }) => employee.id === id);
    if (own.some(({ assignment }) => upcomingIds.has(assignment.shiftId))) continue;
    absencesWithoutEffect.push({
      employeeId: id,
      name: employeesById.get(id)!.name,
      reason: own.length > 0 ? "already-started" : "not-planned",
    });
  }
  absencesWithoutEffect.sort((a, b) => compareText(a.name, b.name) || compareText(a.employeeId, b.employeeId));

  const countOf = (outcome: SlotOutcome): number => slots.filter((slot) => slot.outcome === outcome).length;
  return {
    date,
    asOf: input.asOf,
    slots,
    excludedShifts: shifts
      .filter(({ startsAt }) => startsAt <= now)
      .map(({ shift, startsAt }) => ({
        shiftId: shift.id,
        shiftName: shift.name,
        startsAt: new Date(startsAt).toISOString(),
      })),
    absencesWithoutEffect,
    totals: {
      newlyUncovered: countOf("newly-uncovered"),
      alreadyUncovered: countOf("already-uncovered"),
      atLimit: slots.filter((slot) => slot.atLimit).length,
      absencesApplied: absentIds.size - absencesWithoutEffect.length,
    },
  };
}

/** The plan is the authority on start times; the shift definition is used if nobody is planned. */
function findShiftStart(shift: Shift, { assignments, date, utcOffsetMinutes }: ScenarioInput): number {
  const starts = assignments
    .filter((assignment) => assignment.date === date && assignment.shiftId === shift.id)
    .map((assignment) => Date.parse(assignment.startsAt));
  if (starts.length > 0) return Math.min(...starts);
  return Date.parse(`${date}T${shift.startTime}:00.000Z`) - utcOffsetMinutes * 60_000;
}
