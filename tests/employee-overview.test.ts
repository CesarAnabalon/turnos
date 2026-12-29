import assert from "node:assert/strict";
import { test } from "node:test";
import type { EmployeeOverviewInput, ShiftOverview } from "../src/domain/employee-overview.ts";
import type { Shift, ShiftAssignment, TimeEntry } from "../src/domain/types.ts";
import { getEmployeeOverview } from "../src/domain/employee-overview.ts";

// Local time is UTC-3. March 2nd 2026 is a Monday.
const OFFSET = -180;
const at = (day: number, time: string): string =>
  new Date(Date.parse(`2026-03-${String(day).padStart(2, "0")}T${time}:00.000Z`) - OFFSET * 60_000).toISOString();

const shifts: Shift[] = [
  { id: "morning", name: "Morning", startTime: "06:00", endTime: "14:00", toleranceMinutes: 10 },
  { id: "afternoon", name: "Afternoon", startTime: "14:00", endTime: "22:00", toleranceMinutes: 10 },
  { id: "night", name: "Night", startTime: "22:00", endTime: "06:00", toleranceMinutes: 10 },
];

function assign(shiftId: string, day: number, employeeId = "E1"): ShiftAssignment {
  const shift = shifts.find((item) => item.id === shiftId)!;
  return {
    id: `${employeeId}-${shiftId}-${day}`,
    employeeId,
    shiftId,
    date: `2026-03-${String(day).padStart(2, "0")}`,
    startsAt: at(day, shift.startTime),
    endsAt: at(shiftId === "night" ? day + 1 : day, shift.endTime),
  };
}

let entryCount = 0;
const punch = (type: "IN" | "OUT", day: number, time: string, employeeId = "E1"): TimeEntry => ({
  id: `T${String(++entryCount).padStart(3, "0")}`,
  employeeId,
  type,
  occurredAt: at(day, time),
  source: "test-clock",
});

const weekdays = [2, 3, 4, 5, 6].map((day) => assign("morning", day));

const overview = (
  asOf: string,
  timeEntries: TimeEntry[] = [],
  assignments: ShiftAssignment[] = weekdays,
  change: Partial<EmployeeOverviewInput> = {},
) =>
  getEmployeeOverview({
    employee: { id: "E1", name: "Ana", sectorId: "warehouse" },
    sector: { id: "warehouse", name: "Warehouse", minimumCoverage: 1 },
    shifts,
    assignments,
    timeEntries,
    asOf,
    utcOffsetMinutes: OFFSET,
    ...change,
  });

function suggestion(asOf: string, timeEntries: TimeEntry[] = [], assignments = weekdays) {
  const { suggestedPunch, acceptsPunch, current } = overview(asOf, timeEntries, assignments);
  return [suggestedPunch, acceptsPunch, current?.assignmentId ?? null, current?.state ?? null];
}

test("IN is suggested from the early window until the shift ends", () => {
  assert.deepEqual(suggestion(at(3, "01:59")), [null, false, "E1-morning-3", null]);
  assert.deepEqual(suggestion(at(3, "02:00")), ["IN", true, "E1-morning-3", null]);
  assert.deepEqual(suggestion(at(3, "06:00")), ["IN", true, "E1-morning-3", "expected"]);
  assert.deepEqual(suggestion(at(3, "06:30")), ["IN", true, "E1-morning-3", "not-arrived"]);
  assert.deepEqual(suggestion(at(3, "13:59")), ["IN", true, "E1-morning-3", "not-arrived"]);
});

test("IN is not suggested for a shift that has ended", () => {
  assert.deepEqual(suggestion(at(3, "14:00")), [null, true, "E1-morning-3", null]);
});

test("OUT is suggested while a shift is open, even after its end", () => {
  const entries = [punch("IN", 3, "05:55")];
  assert.deepEqual(suggestion(at(3, "05:56"), entries), ["OUT", true, "E1-morning-3", "arrived-early"]);
  assert.deepEqual(suggestion(at(3, "10:00"), entries), ["OUT", true, "E1-morning-3", "present"]);
  assert.deepEqual(suggestion(at(3, "17:59"), entries), ["OUT", true, "E1-morning-3", "past-end"]);
  // Once the window closes, a punch no longer matches it.
  assert.deepEqual(suggestion(at(3, "18:01"), entries), [null, false, "E1-morning-4", null]);
});

test("nothing is suggested once the shift is complete", () => {
  const entries = [punch("IN", 3, "06:00"), punch("OUT", 3, "14:00")];
  const { suggestedPunch, acceptsPunch, current } = overview(at(3, "14:05"), entries);
  assert.deepEqual([suggestedPunch, acceptsPunch, current?.status, current?.workedMinutes], [null, true, "completed", 480]);
});

test("nothing is suggested after an OUT without IN", () => {
  assert.deepEqual(suggestion(at(3, "13:00"), [punch("OUT", 3, "12:55")]), [
    null,
    true,
    "E1-morning-3",
    "out-without-in",
  ]);
});

test("on a day off the next shift is shown, or none if the plan ends", () => {
  assert.deepEqual(suggestion(at(7, "12:00")), [null, false, null, null]);
  assert.deepEqual(suggestion(at(7, "12:00"), [], [...weekdays, assign("morning", 9)]), [
    null,
    false,
    "E1-morning-9",
    null,
  ]);
});

test("consecutive shifts: close the first one, then start the second", () => {
  const assignments = [assign("morning", 3), assign("afternoon", 3)];
  const clockIn = punch("IN", 3, "06:00");
  assert.deepEqual(suggestion(at(3, "14:02"), [clockIn], assignments).slice(0, 3), ["OUT", true, "E1-morning-3"]);
  assert.deepEqual(suggestion(at(3, "14:03"), [clockIn, punch("OUT", 3, "14:02")], assignments).slice(0, 3), [
    "IN",
    true,
    "E1-afternoon-3",
  ]);
});

test("after midnight a night shift still points to the previous day", () => {
  const assignments = [assign("night", 3), assign("night", 4)];
  const result = overview(at(4, "02:00"), [punch("IN", 3, "22:00")], assignments);
  assert.deepEqual([result.suggestedPunch, result.current?.assignmentId], ["OUT", "E1-night-3"]);
  assert.equal(result.current?.date, "2026-03-03");
  assert.deepEqual(
    result.week.map((day) => [day.isToday, day.shifts[0]?.status ?? null]),
    [
      [false, null],
      [false, "in-progress"],
      [true, "scheduled"],
      [false, null],
      [false, null],
      [false, null],
      [false, null],
    ],
  );
});

test("the week runs from Monday to Sunday in local time", () => {
  const datesAt = (asOf: string) => overview(asOf).week.map((day) => day.date);
  const firstWeek = [2, 3, 4, 5, 6, 7, 8].map((day) => `2026-03-0${day}`);
  assert.deepEqual(datesAt(at(2, "00:00")), firstWeek);
  assert.deepEqual(datesAt(at(8, "23:59")), firstWeek);
  assert.equal(datesAt(at(9, "00:00"))[0], "2026-03-09");
  assert.equal(overview(at(8, "23:59")).week.findIndex((day) => day.isToday), 6);
});

test("dates outside the plan are not presented as days off", () => {
  const plannedDates = { first: "2026-03-03", last: "2026-03-07" };
  const { week } = overview(at(4, "12:00"), [], weekdays, { plannedDates });
  assert.deepEqual(week.map((day) => day.isInPlan), [false, true, true, true, true, true, false]);
});

test("unknown values are null and future days hold only the plan", () => {
  const entries = [punch("IN", 2, "06:20"), punch("OUT", 3, "14:30")];
  const { week } = overview(at(4, "01:00"), entries);
  const values = (shift: ShiftOverview) => [
    shift.status,
    shift.clockInAt,
    shift.clockOutAt,
    shift.workedMinutes,
    shift.lateMinutes,
    shift.earlyLeaveMinutes,
    shift.overtimeMinutes,
  ];
  assert.deepEqual(values(week[0].shifts[0]), ["incomplete", at(2, "06:20"), null, null, 20, null, null]);
  assert.deepEqual(values(week[1].shifts[0]), ["incomplete", null, at(3, "14:30"), null, null, 0, 30]);
  assert.deepEqual(values(week[4].shifts[0]), ["scheduled", null, null, null, null, null, null]);
  assert.equal(week[4].shifts[0].startsAt, at(6, "06:00"));
  assert.deepEqual(week[5].shifts, []);
});

test("totals count only valid pairs and report what is left out", () => {
  const entries = [
    punch("IN", 2, "06:20"),
    punch("OUT", 2, "14:00"),
    punch("IN", 3, "06:00"),
    // Wednesday 4th has no punches; Thursday 5th has its punches in the wrong order.
    punch("OUT", 5, "06:00"),
    punch("IN", 5, "07:00"),
    punch("IN", 6, "06:00"),
  ];
  assert.deepEqual(overview(at(6, "10:00"), entries).totals, {
    workedMinutes: 460,
    plannedShifts: 5,
    completed: 2,
    timesLate: 2,
    absences: 1,
    missingPunches: 1,
    notCounted: { missingPunch: 1, invalidOrder: 1 },
  });
});

test("future entries and other employees change nothing", () => {
  const own = [punch("IN", 3, "06:00")];
  const expected = overview(at(3, "10:00"), own);
  const noisy = overview(
    at(3, "10:00"),
    [...own, punch("OUT", 3, "14:00"), punch("IN", 4, "06:00"), punch("OUT", 3, "09:00", "E2")],
    [...weekdays, assign("afternoon", 3, "E2")],
  );
  assert.deepEqual(noisy, expected);
  assert.doesNotMatch(JSON.stringify(noisy), /E2/);
});
