import type { Shift, ShiftAssignment, TimeEntry } from "./types.ts";

export type AttendancePolicy = {
  /** How long before the planned start an entry can still belong to the assignment. */
  earlyArrivalWindowMinutes: number;
  /** How long after the planned end an entry can still belong to the assignment. */
  lateDepartureWindowMinutes: number;
  /** Same-type entries this close to the kept one are repeated punches. */
  duplicateWindowMinutes: number;
};

export const defaultAttendancePolicy: AttendancePolicy = {
  earlyArrivalWindowMinutes: 240,
  lateDepartureWindowMinutes: 240,
  duplicateWindowMinutes: 5,
};

/**
 * An assignment closes once asOf reaches endsAt plus the late window.
 *
 * - scheduled: not started, no punches.
 * - pending: started, no IN yet, not closed. An OUT without IN also stays pending
 *   until closing (even before the start), because the IN may still be delivered late.
 * - in-progress: IN without OUT, not closed.
 * - completed: both punches exist. Check needsReview: their order may be wrong.
 * - incomplete: closed with exactly one of the two punches.
 * - absent: closed without punches.
 */
export type AttendanceStatus = "scheduled" | "pending" | "in-progress" | "completed" | "incomplete" | "absent";

/**
 * Late, early-leave and overtime minutes are null when the punch is unknown, 0 when
 * within tolerance, and otherwise counted from the planned time. Minutes may be
 * fractional: rounding is left to the caller.
 */
export type AttendanceRecord = {
  assignmentId: string;
  status: AttendanceStatus;
  clockInAt: string | null;
  clockOutAt: string | null;
  lateMinutes: number | null;
  earlyLeaveMinutes: number | null;
  overtimeMinutes: number | null;
  /** True only for incomplete assignments; an absence is not a missing punch. */
  missingIn: boolean;
  missingOut: boolean;
  duplicateEntryIds: string[];
  /** Repeated punches too far apart to be called duplicates. */
  extraEntryIds: string[];
  needsReview: boolean;
  workedMinutes: number | null;
};

export type AttendanceInput = {
  shifts: readonly Shift[];
  assignments: readonly ShiftAssignment[];
  timeEntries: readonly TimeEntry[];
  /** The current instant, UTC ISO 8601. Later entries are ignored. */
  asOf: string;
  policy?: AttendancePolicy;
};

export type AttendanceResult = {
  /** Ordered by planned start, then assignment id. */
  records: AttendanceRecord[];
  /** Entries up to asOf that fit no assignment, ordered by time, then id. */
  unmatchedEntries: TimeEntry[];
};

type Punch = { entry: TimeEntry; time: number };
type Slot = {
  assignment: ShiftAssignment;
  startsAt: number;
  endsAt: number;
  opensAt: number;
  closesAt: number;
  toleranceMinutes: number;
  punches: Punch[];
};

const MINUTE_MS = 60_000;

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function detectAttendance(input: AttendanceInput): AttendanceResult {
  const policy = input.policy ?? defaultAttendancePolicy;
  validatePolicy(policy);
  const asOf = parseUtc(input.asOf, "asOf");

  const slots = buildSlots(input.shifts, input.assignments, policy);
  const slotsByEmployee = Map.groupBy(slots, (slot) => slot.assignment.employeeId);

  const punches = input.timeEntries
    .map((entry): Punch => ({ entry, time: parseUtc(entry.occurredAt, `occurredAt of entry ${entry.id}`) }))
    .filter((punch) => punch.time <= asOf)
    .sort((a, b) => a.time - b.time || compareText(a.entry.id, b.entry.id));

  const unmatchedEntries: TimeEntry[] = [];
  for (const punch of punches) {
    const slot = findNearestSlot(punch.entry.type, punch.time, slotsByEmployee.get(punch.entry.employeeId) ?? []);
    if (slot) slot.punches.push(punch);
    else unmatchedEntries.push(punch.entry);
  }

  return { records: slots.map((slot) => buildRecord(slot, asOf, policy)), unmatchedEntries };
}

/** The assignment that a punch at one instant would count for, among those of one employee. */
export function findMatchingAssignmentId(input: {
  shifts: readonly Shift[];
  assignments: readonly ShiftAssignment[];
  type: TimeEntry["type"];
  at: string;
  policy?: AttendancePolicy;
}): string | null {
  const policy = input.policy ?? defaultAttendancePolicy;
  validatePolicy(policy);
  const slots = buildSlots(input.shifts, input.assignments, policy);
  return findNearestSlot(input.type, parseUtc(input.at, "at"), slots)?.assignment.id ?? null;
}

function validatePolicy(policy: AttendancePolicy): void {
  for (const name of Object.keys(defaultAttendancePolicy) as (keyof AttendancePolicy)[]) {
    const value = policy[name];
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`Invalid policy ${name} (${value}): expected a non-negative number of minutes`);
    }
  }
}

/** Requires the Z suffix: without it Date would silently use the machine's time zone. */
function parseUtc(value: string, name: string): number {
  const time = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/.test(value) ? Date.parse(value) : NaN;
  if (Number.isNaN(time)) throw new Error(`Invalid ${name} "${value}": expected a UTC ISO 8601 timestamp`);
  return time;
}

function buildSlots(
  shifts: readonly Shift[],
  assignments: readonly ShiftAssignment[],
  policy: AttendancePolicy,
): Slot[] {
  const shiftsById = new Map(shifts.map((shift) => [shift.id, shift]));

  return assignments
    .map((assignment): Slot => {
      const shift = shiftsById.get(assignment.shiftId);
      if (!shift) throw new Error(`Assignment ${assignment.id} references unknown shift "${assignment.shiftId}"`);
      const startsAt = parseUtc(assignment.startsAt, `startsAt of assignment ${assignment.id}`);
      const endsAt = parseUtc(assignment.endsAt, `endsAt of assignment ${assignment.id}`);
      return {
        assignment,
        startsAt,
        endsAt,
        opensAt: startsAt - policy.earlyArrivalWindowMinutes * MINUTE_MS,
        closesAt: endsAt + policy.lateDepartureWindowMinutes * MINUTE_MS,
        toleranceMinutes: shift.toleranceMinutes,
        punches: [],
      };
    })
    .sort((a, b) => a.startsAt - b.startsAt || compareText(a.assignment.id, b.assignment.id));
}

/** Slots arrive sorted, so a tie goes to the earliest start, then the lowest id. */
function findNearestSlot(type: TimeEntry["type"], time: number, slots: Slot[]): Slot | null {
  let nearest: Slot | null = null;
  let nearestDistance = Infinity;
  for (const slot of slots) {
    if (time < slot.opensAt || time > slot.closesAt) continue;
    const distance = Math.abs(time - (type === "IN" ? slot.startsAt : slot.endsAt));
    if (distance < nearestDistance) {
      nearest = slot;
      nearestDistance = distance;
    }
  }
  return nearest;
}

function buildRecord(slot: Slot, asOf: number, policy: AttendancePolicy): AttendanceRecord {
  const duplicateEntryIds: string[] = [];
  const extraEntryIds: string[] = [];

  const keepFirst = (type: TimeEntry["type"]): Punch | null => {
    const [kept, ...repeated] = slot.punches.filter((punch) => punch.entry.type === type);
    for (const punch of repeated) {
      const isDuplicate = punch.time - kept.time <= policy.duplicateWindowMinutes * MINUTE_MS;
      (isDuplicate ? duplicateEntryIds : extraEntryIds).push(punch.entry.id);
    }
    return kept ?? null;
  };
  const clockIn = keepFirst("IN");
  const clockOut = keepFirst("OUT");

  const status = resolveStatus(slot, asOf, clockIn !== null, clockOut !== null);
  const isOrderValid = clockIn !== null && clockOut !== null && clockOut.time > clockIn.time;
  const beyondTolerance = (from: number, to: number): number => {
    const minutes = (to - from) / MINUTE_MS;
    return minutes > slot.toleranceMinutes ? minutes : 0;
  };

  return {
    assignmentId: slot.assignment.id,
    status,
    clockInAt: clockIn?.entry.occurredAt ?? null,
    clockOutAt: clockOut?.entry.occurredAt ?? null,
    lateMinutes: clockIn && beyondTolerance(slot.startsAt, clockIn.time),
    earlyLeaveMinutes: clockOut && beyondTolerance(clockOut.time, slot.endsAt),
    overtimeMinutes: clockOut && beyondTolerance(slot.endsAt, clockOut.time),
    missingIn: status === "incomplete" && clockIn === null,
    missingOut: status === "incomplete" && clockOut === null,
    duplicateEntryIds,
    extraEntryIds,
    needsReview: extraEntryIds.length > 0 || (clockIn !== null && clockOut !== null && !isOrderValid),
    workedMinutes: isOrderValid ? (clockOut.time - clockIn.time) / MINUTE_MS : null,
  };
}

function resolveStatus(slot: Slot, asOf: number, hasIn: boolean, hasOut: boolean): AttendanceStatus {
  if (hasIn && hasOut) return "completed";
  if (asOf >= slot.closesAt) return hasIn || hasOut ? "incomplete" : "absent";
  if (hasIn) return "in-progress";
  return hasOut || asOf >= slot.startsAt ? "pending" : "scheduled";
}
