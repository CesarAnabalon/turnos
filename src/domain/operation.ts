import type { AttendancePolicy, AttendanceRecord } from "./attendance.ts";
import type { Employee, Sector, Shift, ShiftAssignment, TimeEntry } from "./types.ts";
import { detectAttendance } from "./attendance.ts";

/**
 * An assignment is active while startsAt <= asOf < endsAt.
 *
 * - present: active, IN without OUT. The only state that counts for coverage.
 * - expected: active, no punches, still within the shift's tolerance.
 * - not-arrived: active, no punches, beyond tolerance.
 * - left: IN and OUT exist, and the shift has not ended.
 * - arrived-early: IN without OUT, and the shift has not started.
 * - past-end: IN without OUT after the shift ended, until the late window closes.
 *   It may be overtime or a forgotten OUT; the punches cannot tell which.
 * - out-without-in: OUT without IN, until the late window closes. The person probably
 *   worked and forgot to punch IN, but has left, so is neither present nor not-arrived.
 *
 * Other assignments (upcoming, finished or closed) are left out of the snapshot.
 */
export type PersonState =
  | "present"
  | "expected"
  | "not-arrived"
  | "left"
  | "arrived-early"
  | "past-end"
  | "out-without-in";

/**
 * - covered: present reaches the minimum.
 * - starting: below the minimum, but present plus expected would reach it.
 * - under-minimum: anything else.
 */
export type CoverageState = "covered" | "starting" | "under-minimum";

export type PersonStatus = {
  assignmentId: string;
  employeeId: string;
  name: string;
  shiftId: string;
  shiftName: string;
  startsAt: string;
  endsAt: string;
  state: PersonState;
  clockInAt: string | null;
  clockOutAt: string | null;
  lateMinutes: number | null;
  /** Only set for not-arrived. */
  minutesSinceStart: number | null;
  needsReview: boolean;
};

export type SectorStatus = {
  sectorId: string;
  name: string;
  minimumCoverage: number;
  /** Active assignments, whatever their state. */
  planned: number;
  present: number;
  coverage: CoverageState;
  /** States needing attention first, then by planned start, name and assignment id. */
  people: PersonStatus[];
};

export type OperationSnapshot = {
  asOf: string;
  /** Ordered by name, then id. */
  sectors: SectorStatus[];
  totals: {
    planned: number;
    present: number;
    expected: number;
    notArrived: number;
    sectorsUnderMinimum: number;
  };
  unmatchedEntries: TimeEntry[];
};

export type OperationInput = {
  sectors: readonly Sector[];
  employees: readonly Employee[];
  shifts: readonly Shift[];
  assignments: readonly ShiftAssignment[];
  timeEntries: readonly TimeEntry[];
  /** The current instant, UTC ISO 8601. */
  asOf: string;
  policy?: AttendancePolicy;
};

const MINUTE_MS = 60_000;

const STATE_ORDER: Record<PersonState, number> = {
  "not-arrived": 0,
  left: 1,
  "out-without-in": 2,
  "past-end": 3,
  expected: 4,
  present: 5,
  "arrived-early": 6,
};

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function getOperationSnapshot(input: OperationInput): OperationSnapshot {
  const { shifts, assignments, timeEntries, asOf, policy } = input;
  const { records, unmatchedEntries } = detectAttendance({ shifts, assignments, timeEntries, asOf, policy });
  const now = Date.parse(asOf);

  const assignmentsById = new Map(assignments.map((assignment) => [assignment.id, assignment]));
  const employeesById = new Map(input.employees.map((employee) => [employee.id, employee]));
  const shiftsById = new Map(shifts.map((shift) => [shift.id, shift]));
  const sectors = new Map(
    input.sectors.map((sector): [string, SectorStatus] => [
      sector.id,
      {
        sectorId: sector.id,
        name: sector.name,
        minimumCoverage: sector.minimumCoverage,
        planned: 0,
        present: 0,
        coverage: "covered",
        people: [],
      },
    ]),
  );

  for (const record of records) {
    const assignment = assignmentsById.get(record.assignmentId)!;
    const shift = shiftsById.get(assignment.shiftId)!;
    const employee = employeesById.get(assignment.employeeId);
    if (!employee) {
      throw new Error(`Assignment ${assignment.id} references unknown employee "${assignment.employeeId}"`);
    }
    const sector = sectors.get(employee.sectorId);
    if (!sector) throw new Error(`Employee ${employee.id} references unknown sector "${employee.sectorId}"`);

    const startsAt = Date.parse(assignment.startsAt);
    const isActive = startsAt <= now && now < Date.parse(assignment.endsAt);
    if (isActive) sector.planned++;

    const minutesSinceStart = (now - startsAt) / MINUTE_MS;
    const state = resolvePersonState(record, assignment, shift.toleranceMinutes, now);
    if (state === null) continue;
    if (state === "present") sector.present++;

    sector.people.push({
      assignmentId: assignment.id,
      employeeId: employee.id,
      name: employee.name,
      shiftId: shift.id,
      shiftName: shift.name,
      startsAt: assignment.startsAt,
      endsAt: assignment.endsAt,
      state,
      clockInAt: record.clockInAt,
      clockOutAt: record.clockOutAt,
      lateMinutes: record.lateMinutes,
      minutesSinceStart: state === "not-arrived" ? minutesSinceStart : null,
      needsReview: record.needsReview,
    });
  }

  const totals = { planned: 0, present: 0, expected: 0, notArrived: 0, sectorsUnderMinimum: 0 };
  for (const sector of sectors.values()) {
    const countOf = (state: PersonState) => sector.people.filter((person) => person.state === state).length;
    const expected = countOf("expected");
    if (sector.present >= sector.minimumCoverage) sector.coverage = "covered";
    else if (sector.present + expected >= sector.minimumCoverage) sector.coverage = "starting";
    else sector.coverage = "under-minimum";

    sector.people.sort(
      (a, b) =>
        STATE_ORDER[a.state] - STATE_ORDER[b.state] ||
        Date.parse(a.startsAt) - Date.parse(b.startsAt) ||
        compareText(a.name, b.name) ||
        compareText(a.assignmentId, b.assignmentId),
    );

    totals.planned += sector.planned;
    totals.present += sector.present;
    totals.expected += expected;
    totals.notArrived += countOf("not-arrived");
    if (sector.coverage === "under-minimum") totals.sectorsUnderMinimum++;
  }

  return {
    asOf,
    sectors: [...sectors.values()].sort(
      (a, b) => compareText(a.name, b.name) || compareText(a.sectorId, b.sectorId),
    ),
    totals,
    unmatchedEntries,
  };
}

/** Returns null for assignments that the snapshot leaves out. */
export function resolvePersonState(
  record: AttendanceRecord,
  assignment: ShiftAssignment,
  toleranceMinutes: number,
  now: number,
): PersonState | null {
  const startsAt = Date.parse(assignment.startsAt);
  const hasStarted = now >= startsAt;
  const hasEnded = now >= Date.parse(assignment.endsAt);

  switch (record.status) {
    case "in-progress":
      if (!hasStarted) return "arrived-early";
      return hasEnded ? "past-end" : "present";
    case "completed":
      return hasEnded ? null : "left";
    case "pending":
      if (record.clockOutAt !== null) return "out-without-in";
      if (hasEnded) return null;
      return now - startsAt > toleranceMinutes * MINUTE_MS ? "not-arrived" : "expected";
    default:
      return null;
  }
}
