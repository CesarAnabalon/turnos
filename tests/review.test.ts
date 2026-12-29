import assert from "node:assert/strict";
import { test } from "node:test";
import type { CorrectionProposal, ReviewInput } from "../src/domain/review.ts";
import type { Correction, Shift, ShiftAssignment, TimeEntry } from "../src/domain/types.ts";
import {
  findConfirmedShifts,
  findSupersededEntryIds,
  getShiftReview,
  listReviewItems,
  planCorrection,
} from "../src/domain/review.ts";

// Local time is UTC-3.
const OFFSET = -180;
const at = (day: number, time: string): string =>
  new Date(Date.parse(`2026-03-0${day}T${time}:00.000Z`) - OFFSET * 60_000).toISOString();

const shifts: Shift[] = [
  { id: "morning", name: "Morning", startTime: "06:00", endTime: "14:00", toleranceMinutes: 10 },
  { id: "night", name: "Night", startTime: "22:00", endTime: "06:00", toleranceMinutes: 10 },
];
const assign = (day: number, shiftId = "morning", employeeId = "E1"): ShiftAssignment => ({
  id: `${employeeId}-${shiftId}-${day}`,
  employeeId,
  shiftId,
  date: `2026-03-0${day}`,
  startsAt: at(day, shiftId === "night" ? "22:00" : "06:00"),
  endsAt: shiftId === "night" ? at(day + 1, "06:00") : at(day, "14:00"),
});
const punch = (id: string, type: "IN" | "OUT", day: number, time: string, source = "test-clock"): TimeEntry => ({
  id,
  employeeId: "E1",
  type,
  occurredAt: at(day, time),
  source,
});

const input = (timeEntries: TimeEntry[], change: Partial<ReviewInput> = {}): ReviewInput => ({
  shifts,
  assignments: [assign(2), assign(3), assign(4)],
  timeEntries,
  corrections: [],
  asOf: at(5, "12:00"),
  utcOffsetMinutes: OFFSET,
  ...change,
});
const all = { from: "2026-03-01", to: "2026-03-09" };

/** Proposes against the current state unless a revision is given. */
function propose(state: ReviewInput, proposal: Partial<CorrectionProposal>) {
  const assignmentId = proposal.assignmentId === undefined ? "E1-morning-3" : proposal.assignmentId;
  const revision = assignmentId === null ? null : (getShiftReview(state, assignmentId)?.revision ?? null);
  return planCorrection(state, {
    action: "ADD",
    targetEntryId: null,
    type: null,
    localTime: null,
    revision,
    ...proposal,
    assignmentId,
  });
}
const problemOf = (result: ReturnType<typeof planCorrection>) => (result.ok ? null : result.problem);

test("the list holds what needs attention, newest first", () => {
  const entries = [
    punch("a", "IN", 2, "06:00"),
    punch("b", "OUT", 3, "14:00"),
    punch("c", "IN", 5, "11:00"),
  ];
  const items = listReviewItems({ ...input(entries), ...all });
  assert.deepEqual(
    items.map((item) => [item.kind === "shift" ? item.assignment.id : item.entry.id, item.issues]),
    [
      ["c", ["unmatched"]],
      ["E1-morning-4", ["absence"]],
      ["E1-morning-3", ["missing-in"]],
      ["E1-morning-2", ["missing-out"]],
    ],
  );
  const limited = listReviewItems({ ...input(entries), from: "2026-03-03", to: "2026-03-03" });
  assert.equal(limited.length, 1);
});

test("wrong order and extra punches are inconsistent; complete, duplicated and open shifts are fine", () => {
  const entries = [
    punch("a", "OUT", 2, "06:00"),
    punch("b", "IN", 2, "08:00"),
    punch("c", "IN", 3, "06:00"),
    punch("d", "IN", 3, "09:00"),
    punch("e", "OUT", 3, "14:00"),
    punch("f", "IN", 4, "06:00"),
    punch("g", "IN", 4, "06:02"),
    punch("h", "OUT", 4, "14:00"),
  ];
  const items = listReviewItems({ ...input(entries), ...all });
  assert.deepEqual(items.map((item) => item.issues), [["inconsistent"], ["inconsistent"]]);

  const open = input([punch("a", "IN", 2, "06:00")], { asOf: at(2, "17:00") });
  assert.deepEqual(listReviewItems({ ...open, ...all }), []);
});

test("a review shows the punches up to now with their role", () => {
  const entries = [
    punch("a", "IN", 3, "06:00"),
    punch("b", "IN", 3, "06:03"),
    punch("c", "IN", 3, "09:00"),
    punch("d", "OUT", 3, "14:00"),
  ];
  const review = getShiftReview(input(entries, { asOf: at(3, "10:00") }), "E1-morning-3");
  assert.deepEqual(review?.punches.map(({ id, role }) => [id, role]), [["a", "used"], ["b", "duplicate"], ["c", "extra"]]);
  assert.deepEqual(review?.window, { from: at(3, "02:00"), to: at(3, "18:00") });
  assert.doesNotMatch(JSON.stringify(review), /"d"/);
  assert.equal(getShiftReview(input([]), "missing"), null);
});

test("adding a forgotten punch gives the worked time before saving", () => {
  const state = input([punch("a", "IN", 3, "06:00")]);
  const result = propose(state, { type: "OUT", localTime: "2026-03-03T14:30" });
  assert.ok(result.ok);
  const { before, after, punch: added } = result.plan;
  assert.deepEqual([before?.status, before?.issues, before?.workedMinutes], ["incomplete", ["missing-out"], null]);
  assert.deepEqual([after?.status, after?.issues, after?.workedMinutes], ["completed", [], 510]);
  assert.equal(after?.overtimeMinutes, 30);
  assert.deepEqual(added, { employeeId: "E1", type: "OUT", occurredAt: at(3, "14:30") });
});

test("replacing can change time and type, and voiding removes", () => {
  const state = input([punch("a", "IN", 3, "06:30"), punch("b", "IN", 3, "14:00")]);
  const byTime = propose(state, { action: "REPLACE", targetEntryId: "a", localTime: "2026-03-03T06:00" });
  assert.ok(byTime.ok);
  assert.deepEqual([byTime.plan.punch?.type, byTime.plan.after?.lateMinutes], ["IN", 0]);
  const byType = propose(state, { action: "REPLACE", targetEntryId: "b", type: "OUT", localTime: "2026-03-03T14:00" });
  assert.ok(byType.ok);
  assert.deepEqual([byType.plan.after?.status, byType.plan.after?.workedMinutes], ["completed", 450]);
  const voided = propose(state, { action: "VOID", targetEntryId: "b" });
  assert.ok(voided.ok);
  assert.deepEqual([voided.plan.after?.issues, voided.plan.punch], [["missing-out"], null]);
});

test("a night shift accepts times after midnight", () => {
  const state = input([punch("a", "IN", 3, "22:00")], { assignments: [assign(3, "night")] });
  const result = propose(state, { assignmentId: "E1-night-3", type: "OUT", localTime: "2026-03-04T06:00" });
  assert.ok(result.ok);
  assert.equal(result.plan.after?.workedMinutes, 480);
});

test("impossible times and targets are rejected", () => {
  const state = input([punch("a", "IN", 3, "06:00"), punch("later", "OUT", 3, "14:00")], { asOf: at(3, "12:00") });
  const out = (localTime: string | null) => problemOf(propose(state, { type: "OUT", localTime }));
  assert.equal(out(null), "invalid-time");
  assert.equal(out("2026-02-30T12:00"), "invalid-time");
  assert.equal(out("2026-03-03T12:00:00Z"), "invalid-time");
  assert.equal(out("2026-03-03T12:00"), null);
  assert.equal(out("2026-03-03T12:01"), "future-time");
  assert.equal(out("2026-03-03T01:59"), "outside-window");
  assert.equal(problemOf(propose(state, { type: "IN", localTime: "2026-03-03T07:00" })), "already-present");
  const replace = (change: Partial<CorrectionProposal>) => problemOf(propose(state, { action: "REPLACE", ...change }));
  assert.equal(replace({ targetEntryId: "a", localTime: "2026-03-03T06:00" }), "unchanged");
  assert.equal(replace({ targetEntryId: "nope", localTime: "2026-03-03T07:00" }), "unknown-target");
  assert.equal(replace({ targetEntryId: "later", localTime: "2026-03-03T07:00" }), "unknown-target");
  assert.equal(problemOf(propose(state, { assignmentId: "nope" })), "unknown-shift");
});

test("a time that would count for another shift is rejected", () => {
  const nights = { assignments: [assign(3), assign(3, "night")] };
  const state = input([], nights);
  // 18:00 is inside the window of both, and nearer to the start of the night shift.
  assert.equal(problemOf(propose(state, { type: "IN", localTime: "2026-03-03T18:00" })), "other-shift");
});

test("a changed shift makes an older proposal stale", () => {
  const opened = getShiftReview(input([punch("a", "IN", 3, "06:00")]), "E1-morning-3")!;
  const now = input([punch("a", "IN", 3, "06:00"), punch("b", "IN", 3, "09:00")]);
  const proposal = { type: "OUT", localTime: "2026-03-03T14:00", revision: opened.revision } as const;
  assert.equal(problemOf(propose(now, proposal)), "stale");
  assert.equal(problemOf(propose(now, { ...proposal, revision: null })), "stale");
});

const confirmation = (assignmentId: string, confirmedState: string | null): Correction => ({
  id: "C-1",
  action: "CONFIRM",
  targetEntry: null,
  newEntry: null,
  assignmentId,
  employeeId: "E1",
  reason: "Seen",
  supervisorName: "Sonia",
  simulatedAt: at(5, "12:00"),
  recordedAt: at(5, "12:00"),
  confirmedState,
});

test("a confirmed shift leaves the list until its punches change", () => {
  const entries = [punch("a", "IN", 3, "06:00")];
  const state = input(entries, { assignments: [assign(3)] });
  const result = propose(state, { action: "CONFIRM" });
  assert.ok(result.ok);
  assert.deepEqual([result.plan.after?.confirmed, result.plan.after?.issues], [true, ["missing-out"]]);

  const corrections = [confirmation("E1-morning-3", result.plan.confirmedState)];
  const confirmed = { ...state, corrections };
  assert.deepEqual(listReviewItems({ ...confirmed, ...all }), []);
  assert.deepEqual([...findConfirmedShifts(confirmed)], ["E1-morning-3"]);
  assert.equal(problemOf(propose(confirmed, { action: "CONFIRM" })), "nothing-to-confirm");

  const changed = { ...confirmed, timeEntries: [...entries, punch("b", "IN", 3, "09:00")] };
  assert.equal(listReviewItems({ ...changed, ...all }).length, 1);
  assert.equal(findConfirmedShifts(changed).size, 0);
});

test("only shifts with something to review can be confirmed", () => {
  const state = input([punch("a", "IN", 3, "06:00"), punch("b", "OUT", 3, "14:00")]);
  assert.equal(problemOf(propose(state, { action: "CONFIRM" })), "nothing-to-confirm");
});

test("a punch without a shift can only be voided", () => {
  const state = input([punch("x", "IN", 5, "11:00"), punch("a", "IN", 3, "06:00"), punch("y", "IN", 5, "13:00")]);
  const asUnmatched = (change: Partial<CorrectionProposal>) => propose(state, { assignmentId: null, ...change });
  const result = asUnmatched({ action: "VOID", targetEntryId: "x" });
  assert.ok(result.ok);
  assert.deepEqual([result.plan.employeeId, result.plan.before, result.plan.after], ["E1", null, null]);
  assert.equal(problemOf(asUnmatched({ action: "VOID", targetEntryId: "a" })), "unknown-target");
  assert.equal(problemOf(asUnmatched({ action: "VOID", targetEntryId: "y" })), "unknown-target", "still in the future");
  assert.equal(problemOf(asUnmatched({ action: "ADD", type: "IN", localTime: "2026-03-05T11:00" })), "unknown-shift");
});

test("only clock punches still to come for that shift are superseded", () => {
  const state = input(
    [
      punch("past", "IN", 3, "06:00"),
      punch("hand", "OUT", 3, "13:00", "manual"),
      punch("fixed", "OUT", 3, "13:30", "correction"),
      punch("future", "OUT", 3, "14:00"),
      punch("tomorrow", "IN", 4, "06:00"),
    ],
    { asOf: at(3, "12:00") },
  );
  assert.deepEqual(findSupersededEntryIds(state, "E1-morning-3"), ["future"]);
});
