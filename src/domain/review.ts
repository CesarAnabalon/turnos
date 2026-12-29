import type { AttendancePolicy, AttendanceRecord } from "./attendance.ts";
import type { Correction, CorrectionAction, Employee, Shift, ShiftAssignment, TimeEntry } from "./types.ts";
import { defaultAttendancePolicy, detectAttendance, findMatchingAssignmentId } from "./attendance.ts";
import { CORRECTION_SOURCE, MANUAL_SOURCE } from "./types.ts";

/** What a supervisor has to look at. Inconsistent means a wrong order or repeated punches far apart. */
export type ReviewIssue = "missing-in" | "missing-out" | "inconsistent" | "absence" | "unmatched";

export type ReviewInput = {
  shifts: readonly Shift[];
  assignments: readonly ShiftAssignment[];
  /** Those in force: without voided, replaced or superseded ones. */
  timeEntries: readonly TimeEntry[];
  corrections: readonly Correction[];
  /** The current instant, UTC ISO 8601. Later entries are never used nor returned. */
  asOf: string;
  utcOffsetMinutes: number;
  policy?: AttendancePolicy;
};

export type ShiftConclusion = Omit<AttendanceRecord, "assignmentId" | "duplicateEntryIds" | "extraEntryIds"> & {
  /** What the rules find, whether or not it was confirmed. */
  issues: ReviewIssue[];
  confirmed: boolean;
};

export type ReviewItem =
  | { kind: "shift"; assignment: ShiftAssignment; conclusion: ShiftConclusion; issues: ReviewIssue[] }
  | { kind: "entry"; entry: TimeEntry; date: string; issues: ReviewIssue[] };

export type ReviewedPunch = TimeEntry & { role: "used" | "duplicate" | "extra" };

export type ShiftReview = {
  assignment: ShiftAssignment;
  conclusion: ShiftConclusion;
  punches: ReviewedPunch[];
  /** Instants between which an entry can belong to the shift. */
  window: { from: string; to: string };
  /** Changes whenever the punches or corrections of the shift do. */
  revision: string;
};

export type CorrectionProposal = {
  action: CorrectionAction;
  assignmentId: string | null;
  targetEntryId: string | null;
  type: TimeEntry["type"] | null;
  /** Local wall-clock time, "YYYY-MM-DDTHH:mm". */
  localTime: string | null;
  /** The revision of the shift that the supervisor was looking at. */
  revision: string | null;
};

export type CorrectionProblem =
  | "invalid-time"
  | "future-time"
  | "outside-window"
  | "unchanged"
  | "other-shift"
  | "unknown-shift"
  | "unknown-target"
  | "already-corrected"
  | "already-present"
  | "nothing-to-confirm"
  | "stale";

export type CorrectionPlan = {
  employeeId: string;
  assignmentId: string | null;
  targetEntryId: string | null;
  punch: Pick<TimeEntry, "employeeId" | "type" | "occurredAt"> | null;
  confirmedState: string | null;
  /** Null when no shift is involved. */
  before: ShiftConclusion | null;
  after: ShiftConclusion | null;
};

export type CorrectionResult = { ok: true; plan: CorrectionPlan } | { ok: false; problem: CorrectionProblem };

const MINUTE_MS = 60_000;

const toLocalDate = (instant: string, utcOffsetMinutes: number): string =>
  new Date(Date.parse(instant) + utcOffsetMinutes * MINUTE_MS).toISOString().slice(0, 10);

/** Newest first, for local dates from and to, both included. Confirmed shifts are left out. */
export function listReviewItems(input: ReviewInput & { from: string; to: string }): ReviewItem[] {
  const { from, to, assignments, utcOffsetMinutes } = input;
  const { records, unmatchedEntries } = detectAttendance(input);
  const assignmentsById = new Map(assignments.map((assignment) => [assignment.id, assignment]));
  const isInRange = (date: string): boolean => date >= from && date <= to;

  const items: { at: number; item: ReviewItem }[] = [];
  for (const record of records) {
    const assignment = assignmentsById.get(record.assignmentId)!;
    if (!isInRange(assignment.date) || findIssues(record).length === 0) continue;
    const conclusion = conclude(record, input, assignment);
    if (conclusion.confirmed) continue;
    items.push({
      at: Date.parse(assignment.startsAt),
      item: { kind: "shift", assignment, conclusion, issues: conclusion.issues },
    });
  }
  for (const entry of unmatchedEntries) {
    const date = toLocalDate(entry.occurredAt, utcOffsetMinutes);
    if (!isInRange(date)) continue;
    items.push({ at: Date.parse(entry.occurredAt), item: { kind: "entry", entry, date, issues: ["unmatched"] } });
  }
  return items.sort((a, b) => b.at - a.at).map(({ item }) => item);
}

/** Shifts whose current state was accepted by a supervisor. */
export function findConfirmedShifts(input: ReviewInput): Set<string> {
  const ids = new Set(
    input.corrections.flatMap(({ action, assignmentId }) => (action === "CONFIRM" && assignmentId ? [assignmentId] : [])),
  );
  return new Set([...ids].filter((id) => getShiftReview(input, id)?.conclusion.confirmed));
}

/** Null when the assignment does not exist. */
export function getShiftReview(input: ReviewInput, assignmentId: string): ShiftReview | null {
  const assignment = input.assignments.find((item) => item.id === assignmentId);
  if (!assignment) return null;
  const policy = input.policy ?? defaultAttendancePolicy;
  const own = ofEmployee(input, assignment.employeeId);
  const record = detectOne(own, assignmentId);
  const entries = findShiftEntries(own, assignment);
  const ownCorrections = input.corrections.filter((correction) => correction.assignmentId === assignmentId);
  const roleOf = ({ id }: TimeEntry): ReviewedPunch["role"] => {
    if (record.duplicateEntryIds.includes(id)) return "duplicate";
    return record.extraEntryIds.includes(id) ? "extra" : "used";
  };
  return {
    assignment,
    conclusion: conclude(record, own, assignment),
    punches: entries.map((entry) => ({ ...entry, role: roleOf(entry) })),
    window: {
      from: new Date(Date.parse(assignment.startsAt) - policy.earlyArrivalWindowMinutes * MINUTE_MS).toISOString(),
      to: new Date(Date.parse(assignment.endsAt) + policy.lateDepartureWindowMinutes * MINUTE_MS).toISOString(),
    },
    revision: JSON.stringify([entries.map((entry) => entry.id), ownCorrections.map((correction) => correction.id)]),
  };
}

/** Checks a correction against the current state and works out its effect. Changes nothing. */
export function planCorrection(input: ReviewInput, proposal: CorrectionProposal): CorrectionResult {
  const fail = (problem: CorrectionProblem): CorrectionResult => ({ ok: false, problem });
  const { action, assignmentId, targetEntryId } = proposal;

  const wasCorrected = input.corrections.some(({ targetEntry }) => targetEntry?.id === targetEntryId);
  if (targetEntryId !== null && wasCorrected) return fail("already-corrected");
  if (assignmentId === null) return planUnmatchedVoid(input, proposal);

  const review = getShiftReview(input, assignmentId);
  if (!review) return fail("unknown-shift");
  const { assignment, conclusion: before, punches } = review;
  const target = punches.find((punch) => punch.id === targetEntryId) ?? null;
  if (targetEntryId !== null && !target) return fail("unknown-target");
  if (proposal.revision !== review.revision) return fail("stale");

  const { employeeId } = assignment;
  const plan = { employeeId, assignmentId, targetEntryId, punch: null, confirmedState: null, before };
  if (action === "CONFIRM") {
    if (before.issues.length === 0 || before.confirmed) return fail("nothing-to-confirm");
    const confirmedState = describeState(before.status, punches);
    return { ok: true, plan: { ...plan, confirmedState, after: { ...before, confirmed: true } } };
  }

  const own = ofEmployee(input, employeeId);
  const remaining = own.timeEntries.filter((entry) => entry.id !== targetEntryId);
  const concludeWith = (timeEntries: TimeEntry[]): ShiftConclusion => {
    const changed = { ...own, timeEntries };
    return conclude(detectOne(changed, assignmentId), changed, assignment);
  };
  if (action === "VOID") {
    if (!target) return fail("unknown-target");
    return { ok: true, plan: { ...plan, after: concludeWith(remaining) } };
  }

  if (action === "REPLACE" && !target) return fail("unknown-target");
  const type = proposal.type ?? target?.type;
  const time = parseLocalTime(proposal.localTime, input.utcOffsetMinutes);
  if (!type || time === null) return fail("invalid-time");
  if (time > Date.parse(input.asOf)) return fail("future-time");
  if (action === "ADD" && punches.some((punch) => punch.type === type)) return fail("already-present");

  const occurredAt = new Date(time).toISOString();
  if (target && target.type === type && Date.parse(target.occurredAt) === time) return fail("unchanged");
  const matchedId = findMatchingAssignmentId({ ...own, type, at: occurredAt });
  if (matchedId === null) return fail("outside-window");
  if (matchedId !== assignmentId) return fail("other-shift");

  const punch = { employeeId, type, occurredAt };
  const after = concludeWith([...remaining, { ...punch, id: "proposed", source: CORRECTION_SOURCE }]);
  return { ok: true, plan: { ...plan, punch, after } };
}

/**
 * Once people record a shift by hand, what its clock feed had still to deliver would contradict them.
 * Entries up to asOf stay: they are known, and a supervisor can correct them one by one.
 */
export function findSupersededEntryIds(input: ReviewInput, assignmentId: string): string[] {
  const assignment = input.assignments.find((item) => item.id === assignmentId);
  if (!assignment) return [];
  const own = ofEmployee(input, assignment.employeeId);
  const now = Date.parse(input.asOf);
  return own.timeEntries
    .filter(
      (entry) =>
        entry.source !== MANUAL_SOURCE &&
        entry.source !== CORRECTION_SOURCE &&
        Date.parse(entry.occurredAt) > now &&
        findMatchingAssignmentId({ ...own, type: entry.type, at: entry.occurredAt }) === assignmentId,
    )
    .map((entry) => entry.id);
}

function planUnmatchedVoid(input: ReviewInput, { action, targetEntryId }: CorrectionProposal): CorrectionResult {
  if (action !== "VOID") return { ok: false, problem: "unknown-shift" };
  const { unmatchedEntries } = detectAttendance(input);
  const target = unmatchedEntries.find((entry) => entry.id === targetEntryId);
  if (!target) return { ok: false, problem: "unknown-target" };
  return {
    ok: true,
    plan: {
      employeeId: target.employeeId,
      assignmentId: null,
      targetEntryId,
      punch: null,
      confirmedState: null,
      before: null,
      after: null,
    },
  };
}

function ofEmployee(input: ReviewInput, employeeId: Employee["id"]) {
  return {
    ...input,
    assignments: input.assignments.filter((assignment) => assignment.employeeId === employeeId),
    timeEntries: input.timeEntries.filter((entry) => entry.employeeId === employeeId),
  };
}

const detectOne = (input: ReviewInput, assignmentId: string): AttendanceRecord =>
  detectAttendance(input).records.find((record) => record.assignmentId === assignmentId)!;

/** Entries up to asOf that count for the assignment, ordered by time, then id. */
function findShiftEntries(input: ReviewInput, assignment: ShiftAssignment): TimeEntry[] {
  const own = ofEmployee(input, assignment.employeeId);
  const now = Date.parse(input.asOf);
  return own.timeEntries
    .filter(
      (entry) =>
        Date.parse(entry.occurredAt) <= now &&
        findMatchingAssignmentId({ ...own, type: entry.type, at: entry.occurredAt }) === assignment.id,
    )
    .sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || (a.id < b.id ? -1 : 1));
}

function findIssues(record: AttendanceRecord): ReviewIssue[] {
  const issues: ReviewIssue[] = [];
  if (record.status === "absent") issues.push("absence");
  if (record.missingIn) issues.push("missing-in");
  if (record.missingOut) issues.push("missing-out");
  if (record.needsReview) issues.push("inconsistent");
  return issues;
}

function conclude(record: AttendanceRecord, input: ReviewInput, assignment: ShiftAssignment): ShiftConclusion {
  const { assignmentId, duplicateEntryIds, extraEntryIds, ...rest } = record;
  const confirmations = input.corrections.filter(
    (correction) => correction.action === "CONFIRM" && correction.assignmentId === assignmentId,
  );
  let confirmed = false;
  if (confirmations.length > 0) {
    const state = describeState(record.status, findShiftEntries(input, assignment));
    confirmed = confirmations.some((correction) => correction.confirmedState === state);
  }
  return { ...rest, issues: findIssues(record), confirmed };
}

const describeState = (status: AttendanceRecord["status"], entries: readonly TimeEntry[]): string =>
  JSON.stringify([status, ...entries.map((entry) => entry.id).sort()]);

/** The round trip rejects dates such as 2026-02-30 that Date would roll over. */
function parseLocalTime(value: string | null, utcOffsetMinutes: number): number | null {
  if (value === null || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  const time = Date.parse(`${value}:00.000Z`);
  if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 16) !== value) return null;
  return time - utcOffsetMinutes * MINUTE_MS;
}
