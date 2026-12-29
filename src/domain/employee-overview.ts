import type { AttendancePolicy, AttendanceRecord, AttendanceStatus } from "./attendance.ts";
import type { PersonState } from "./operation.ts";
import type { Employee, Sector, Shift, ShiftAssignment, TimeEntry } from "./types.ts";
import { defaultAttendancePolicy, detectAttendance, findMatchingAssignmentId } from "./attendance.ts";
import { resolvePersonState } from "./operation.ts";

/** One assignment with what is known about it at asOf. Unknown values are null, never 0. */
export type ShiftOverview = {
  assignmentId: string;
  shiftName: string;
  /** Local date on which the shift starts. */
  date: string;
  startsAt: string;
  endsAt: string;
  status: AttendanceStatus;
  /** As in the operation snapshot; null when it has none, such as upcoming or finished shifts. */
  state: PersonState | null;
  clockInAt: string | null;
  clockOutAt: string | null;
  workedMinutes: number | null;
  lateMinutes: number | null;
  earlyLeaveMinutes: number | null;
  overtimeMinutes: number | null;
  needsReview: boolean;
};

export type DayOverview = {
  date: string;
  isToday: boolean;
  /** False when the plan does not reach this date, so an empty day is not a day off. */
  isInPlan: boolean;
  /** Normally one; empty on a day off. */
  shifts: ShiftOverview[];
};

export type EmployeeOverview = {
  asOf: string;
  employee: { id: string; name: string; sectorName: string };
  /** The assignment a punch would count for now, otherwise the next one. */
  current: ShiftOverview | null;
  /** Whether a punch at asOf would match an assignment. */
  acceptsPunch: boolean;
  suggestedPunch: TimeEntry["type"] | null;
  /** The local week of asOf, Monday to Sunday. */
  week: DayOverview[];
  totals: {
    workedMinutes: number;
    plannedShifts: number;
    completed: number;
    timesLate: number;
    absences: number;
    missingPunches: number;
    /** Shifts that workedMinutes leaves out. */
    notCounted: { missingPunch: number; invalidOrder: number };
  };
};

export type EmployeeOverviewInput = {
  employee: Employee;
  sector: Sector;
  shifts: readonly Shift[];
  /** Assignments and entries of other employees are ignored. */
  assignments: readonly ShiftAssignment[];
  timeEntries: readonly TimeEntry[];
  asOf: string;
  utcOffsetMinutes: number;
  /** First and last local dates of the plan. Without it, every date is taken as planned. */
  plannedDates?: { first: string; last: string };
  policy?: AttendancePolicy;
};

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const toDate = (time: number): string => new Date(time).toISOString().slice(0, 10);

export function getEmployeeOverview(input: EmployeeOverviewInput): EmployeeOverview {
  const { employee, sector, shifts, asOf, utcOffsetMinutes, plannedDates } = input;
  const policy = input.policy ?? defaultAttendancePolicy;
  const assignments = input.assignments.filter((assignment) => assignment.employeeId === employee.id);
  const timeEntries = input.timeEntries.filter((entry) => entry.employeeId === employee.id);

  const { records } = detectAttendance({ shifts, assignments, timeEntries, asOf, policy });
  const now = Date.parse(asOf);
  const assignmentsById = new Map(assignments.map((assignment) => [assignment.id, assignment]));
  const shiftsById = new Map(shifts.map((shift) => [shift.id, shift]));
  const overviews = records.map((record) => {
    const assignment = assignmentsById.get(record.assignmentId)!;
    return describeShift(record, assignment, shiftsById.get(assignment.shiftId)!, now);
  });

  const targetOf = (type: TimeEntry["type"]): ShiftOverview | null => {
    const id = findMatchingAssignmentId({ shifts, assignments, type, at: asOf, policy });
    return overviews.find((overview) => overview.assignmentId === id) ?? null;
  };
  const { current, acceptsPunch, suggestedPunch } = suggest(targetOf("IN"), targetOf("OUT"), overviews, now);

  const week = buildWeek(overviews, now + utcOffsetMinutes * MINUTE_MS, plannedDates);
  return {
    asOf,
    employee: { id: employee.id, name: employee.name, sectorName: sector.name },
    current,
    acceptsPunch,
    suggestedPunch,
    week,
    totals: sumUp(week.flatMap((day) => day.shifts)),
  };
}

function describeShift(
  record: AttendanceRecord,
  assignment: ShiftAssignment,
  shift: Shift,
  now: number,
): ShiftOverview {
  return {
    assignmentId: assignment.id,
    shiftName: shift.name,
    date: assignment.date,
    startsAt: assignment.startsAt,
    endsAt: assignment.endsAt,
    status: record.status,
    state: resolvePersonState(record, assignment, shift.toleranceMinutes, now),
    clockInAt: record.clockInAt,
    clockOutAt: record.clockOutAt,
    workedMinutes: record.workedMinutes,
    lateMinutes: record.lateMinutes,
    earlyLeaveMinutes: record.earlyLeaveMinutes,
    overtimeMinutes: record.overtimeMinutes,
    needsReview: record.needsReview,
  };
}

/**
 * An open shift comes first: leaving it matters more than starting the next one.
 * IN is not suggested once a shift has ended, since it would record an arrival after the end.
 */
function suggest(
  inTarget: ShiftOverview | null,
  outTarget: ShiftOverview | null,
  overviews: ShiftOverview[],
  now: number,
): Pick<EmployeeOverview, "current" | "acceptsPunch" | "suggestedPunch"> {
  if (outTarget?.clockInAt && !outTarget.clockOutAt) {
    return { current: outTarget, acceptsPunch: true, suggestedPunch: "OUT" };
  }
  if (inTarget && !inTarget.clockInAt && !inTarget.clockOutAt && now < Date.parse(inTarget.endsAt)) {
    return { current: inTarget, acceptsPunch: true, suggestedPunch: "IN" };
  }
  const target = outTarget ?? inTarget;
  if (target) return { current: target, acceptsPunch: true, suggestedPunch: null };

  const next = overviews.find((overview) => Date.parse(overview.startsAt) > now) ?? null;
  return { current: next, acceptsPunch: false, suggestedPunch: null };
}

function buildWeek(
  overviews: ShiftOverview[],
  localNow: number,
  plannedDates: EmployeeOverviewInput["plannedDates"],
): DayOverview[] {
  const today = toDate(localNow);
  const daysSinceMonday = (new Date(localNow).getUTCDay() + 6) % 7;
  return Array.from({ length: 7 }, (_, index) => {
    const date = toDate(localNow + (index - daysSinceMonday) * DAY_MS);
    return {
      date,
      isToday: date === today,
      isInPlan: !plannedDates || (date >= plannedDates.first && date <= plannedDates.last),
      shifts: overviews.filter((overview) => overview.date === date),
    };
  });
}

function sumUp(shifts: ShiftOverview[]): EmployeeOverview["totals"] {
  const count = (matches: (shift: ShiftOverview) => boolean): number => shifts.filter(matches).length;
  const incomplete = count((shift) => shift.status === "incomplete");
  return {
    workedMinutes: shifts.reduce((sum, shift) => sum + (shift.workedMinutes ?? 0), 0),
    plannedShifts: shifts.length,
    completed: count((shift) => shift.status === "completed"),
    timesLate: count((shift) => (shift.lateMinutes ?? 0) > 0),
    absences: count((shift) => shift.status === "absent"),
    missingPunches: incomplete,
    notCounted: {
      missingPunch: incomplete,
      invalidOrder: count((shift) => shift.status === "completed" && shift.workedMinutes === null),
    },
  };
}
