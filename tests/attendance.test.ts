import assert from "node:assert/strict";
import { test } from "node:test";
import type { AttendanceInput, AttendanceRecord } from "../src/domain/attendance.ts";
import type { Shift, ShiftAssignment, TimeEntry } from "../src/domain/types.ts";
import { defaultAttendancePolicy, detectAttendance } from "../src/domain/attendance.ts";

const shifts: Shift[] = [
  { id: "morning", name: "Morning", startTime: "06:00", endTime: "14:00", toleranceMinutes: 10 },
  { id: "afternoon", name: "Afternoon", startTime: "14:00", endTime: "22:00", toleranceMinutes: 10 },
  { id: "night", name: "Night", startTime: "22:00", endTime: "06:00", toleranceMinutes: 10 },
];

// Local time equals UTC here. Clock times are "HH:mm" on March 2nd unless a day is given.
const at = (time: string, day = "02"): string => `2026-03-${day}T${time}:00.000Z`;

const morning: ShiftAssignment = {
  id: "A1",
  employeeId: "E1",
  shiftId: "morning",
  date: "2026-03-02",
  startsAt: at("06:00"),
  endsAt: at("14:00"),
};
const afternoon: ShiftAssignment = {
  ...morning,
  id: "A2",
  shiftId: "afternoon",
  startsAt: at("14:00"),
  endsAt: at("22:00"),
};
const night: ShiftAssignment = {
  ...morning,
  id: "A3",
  shiftId: "night",
  startsAt: at("22:00"),
  endsAt: at("06:00", "03"),
};

const entry = (id: string, type: "IN" | "OUT", occurredAt: string, employeeId = "E1"): TimeEntry => ({
  id,
  employeeId,
  type,
  occurredAt,
  source: "test-clock",
});

const detect = (input: Partial<AttendanceInput>) =>
  detectAttendance({ shifts, assignments: [morning], timeEntries: [], asOf: at("00:00", "10"), ...input });

/** Record of the morning shift, long after it closed unless asOf is given. */
function recordFor(timeEntries: TimeEntry[], asOf = at("00:00", "10")): AttendanceRecord {
  const { records } = detect({ timeEntries, asOf });
  assert.equal(records.length, 1);
  return records[0];
}

const punches = (inAt: string, outAt: string): TimeEntry[] => [
  entry("T1", "IN", at(inAt)),
  entry("T2", "OUT", at(outAt)),
];

test("on time", () => {
  assert.deepEqual(recordFor(punches("06:00", "14:00")), {
    assignmentId: "A1",
    status: "completed",
    clockInAt: at("06:00"),
    clockOutAt: at("14:00"),
    lateMinutes: 0,
    earlyLeaveMinutes: 0,
    overtimeMinutes: 0,
    missingIn: false,
    missingOut: false,
    duplicateEntryIds: [],
    extraEntryIds: [],
    needsReview: false,
    workedMinutes: 480,
  });
});

test("exactly at tolerance is neither late, early leave nor overtime", () => {
  assert.equal(recordFor(punches("06:10", "14:00")).lateMinutes, 0);
  assert.equal(recordFor(punches("06:00", "13:50")).earlyLeaveMinutes, 0);
  assert.equal(recordFor(punches("06:00", "14:10")).overtimeMinutes, 0);
});

test("one minute over tolerance counts from the planned time", () => {
  assert.equal(recordFor(punches("06:11", "14:00")).lateMinutes, 11);
  assert.equal(recordFor(punches("06:00", "13:49")).earlyLeaveMinutes, 11);
  assert.equal(recordFor(punches("06:00", "14:11")).overtimeMinutes, 11);
});

test("seconds beyond tolerance count and are not rounded", () => {
  const record = recordFor([entry("T1", "IN", "2026-03-02T06:10:30Z"), entry("T2", "OUT", at("14:00"))]);
  assert.equal(record.lateMinutes, 10.5);
  assert.equal(record.workedMinutes, 469.5);
});

test("early leave and overtime exclude each other", () => {
  const early = recordFor(punches("06:00", "13:00"));
  assert.deepEqual([early.earlyLeaveMinutes, early.overtimeMinutes, early.workedMinutes], [60, 0, 420]);
  const overtime = recordFor(punches("06:00", "16:00"));
  assert.deepEqual([overtime.earlyLeaveMinutes, overtime.overtimeMinutes, overtime.workedMinutes], [0, 120, 600]);
});

test("night shift crosses midnight", () => {
  const { records } = detect({
    assignments: [night],
    timeEntries: [entry("T1", "IN", at("22:20")), entry("T2", "OUT", at("05:30", "03"))],
  });
  assert.equal(records[0].status, "completed");
  assert.equal(records[0].lateMinutes, 20);
  assert.equal(records[0].earlyLeaveMinutes, 30);
  assert.equal(records[0].workedMinutes, 430);
});

test("absent: no punches after closing, minutes unknown, no missing punch claimed", () => {
  const record = recordFor([]);
  assert.equal(record.status, "absent");
  assert.deepEqual([record.lateMinutes, record.earlyLeaveMinutes, record.overtimeMinutes], [null, null, null]);
  assert.deepEqual([record.missingIn, record.missingOut, record.workedMinutes], [false, false, null]);
});

test("missing IN leaves lateness unknown", () => {
  const record = recordFor([entry("T2", "OUT", at("15:00"))]);
  assert.equal(record.status, "incomplete");
  assert.deepEqual([record.missingIn, record.missingOut], [true, false]);
  assert.deepEqual([record.lateMinutes, record.earlyLeaveMinutes, record.overtimeMinutes], [null, 0, 60]);
  assert.equal(record.workedMinutes, null);
});

test("missing OUT leaves early leave and overtime unknown", () => {
  const record = recordFor([entry("T1", "IN", at("06:30"))]);
  assert.equal(record.status, "incomplete");
  assert.deepEqual([record.missingIn, record.missingOut], [false, true]);
  assert.deepEqual([record.lateMinutes, record.earlyLeaveMinutes, record.overtimeMinutes], [30, null, null]);
  assert.equal(record.workedMinutes, null);
});

test("duplicates keep the first punch, up to and including the window", () => {
  const record = recordFor([
    ...punches("06:00", "14:00"),
    entry("T3", "IN", at("06:05")),
    entry("T4", "OUT", at("14:02")),
  ]);
  assert.equal(record.clockInAt, at("06:00"));
  assert.equal(record.clockOutAt, at("14:00"));
  assert.deepEqual(record.duplicateEntryIds, ["T3", "T4"]);
  assert.deepEqual(record.extraEntryIds, []);
  assert.equal(record.needsReview, false);
});

test("same-type entries beyond the duplicate window are extra and need review", () => {
  const record = recordFor([...punches("06:00", "14:00"), entry("T3", "IN", at("06:06"))]);
  assert.deepEqual(record.duplicateEntryIds, []);
  assert.deepEqual(record.extraEntryIds, ["T3"]);
  assert.equal(record.needsReview, true);
});

test("an OUT not after the IN needs review and has no worked minutes", () => {
  for (const outAt of ["06:00", "05:00"]) {
    const record = recordFor(punches("06:00", outAt));
    assert.equal(record.status, "completed");
    assert.equal(record.needsReview, true);
    assert.equal(record.workedMinutes, null);
  }
});

test("entries that fit no assignment are returned as unmatched", () => {
  const strangers = [
    entry("T1", "IN", at("01:59")),
    entry("T2", "IN", at("06:00"), "E9"),
    entry("T3", "OUT", at("18:01")),
  ];
  const { records, unmatchedEntries } = detect({ timeEntries: strangers });
  assert.deepEqual(unmatchedEntries, strangers);
  assert.equal(records[0].status, "absent");

  const onTheEdges = [entry("T4", "IN", at("02:00")), entry("T5", "OUT", at("18:00"))];
  const edge = detect({ timeEntries: onTheEdges });
  assert.deepEqual(edge.unmatchedEntries, []);
  assert.equal(edge.records[0].status, "completed");
});

test("status follows asOf", () => {
  const [clockIn, clockOut] = punches("06:00", "14:00");
  const cases: [string, TimeEntry[], string, AttendanceRecord["status"]][] = [
    ["before start", [], at("05:59"), "scheduled"],
    ["at start", [], at("06:00"), "pending"],
    ["just before closing", [], at("17:59"), "pending"],
    ["at closing", [], at("18:00"), "absent"],
    ["clocked in early", [entry("T1", "IN", at("05:50"))], at("05:55"), "in-progress"],
    ["IN only, before closing", [clockIn], at("17:59"), "in-progress"],
    ["IN only, at closing", [clockIn], at("18:00"), "incomplete"],
    ["OUT only, before closing", [clockOut], at("17:59"), "pending"],
    ["OUT only, at closing", [clockOut], at("18:00"), "incomplete"],
    ["both, before closing", [clockIn, clockOut], at("14:00"), "completed"],
  ];
  for (const [name, timeEntries, asOf, status] of cases) {
    const record = recordFor(timeEntries, asOf);
    assert.equal(record.status, status, name);
    assert.equal(record.missingIn || record.missingOut, status === "incomplete", name);
  }
});

test("entries after asOf are ignored", () => {
  const { records, unmatchedEntries } = detect({
    timeEntries: [...punches("06:00", "14:00"), entry("T3", "IN", at("06:00", "05"))],
    asOf: at("13:59"),
  });
  assert.equal(records[0].status, "in-progress");
  assert.equal(records[0].clockOutAt, null);
  assert.deepEqual(unmatchedEntries, []);
});

test("consecutive assignments take the punches nearest to their planned times", () => {
  const { records, unmatchedEntries } = detect({
    assignments: [morning, afternoon],
    timeEntries: [
      entry("T1", "IN", at("06:00")),
      entry("T2", "OUT", at("14:03")),
      entry("T3", "IN", at("13:58")),
      entry("T4", "OUT", at("22:00")),
    ],
  });
  assert.deepEqual(unmatchedEntries, []);
  assert.deepEqual(
    records.map((record) => [record.assignmentId, record.clockInAt, record.clockOutAt, record.needsReview]),
    [
      ["A1", at("06:00"), at("14:03"), false],
      ["A2", at("13:58"), at("22:00"), false],
    ],
  );
});

test("an equally near punch goes to the earlier assignment", () => {
  // 10:00 is four hours from both planned starts.
  const { records } = detect({ assignments: [afternoon, morning], timeEntries: [entry("T1", "IN", at("10:00"))] });
  assert.deepEqual(records.map((record) => [record.assignmentId, record.clockInAt]), [
    ["A1", at("10:00")],
    ["A2", null],
  ]);
});

test("input order does not affect the result and inputs are not modified", () => {
  const assignments = [morning, afternoon, night];
  const timeEntries = [
    ...punches("06:00", "14:00"),
    entry("T3", "IN", at("06:00")),
    entry("T4", "IN", at("06:30")),
    entry("T5", "OUT", at("22:00")),
    entry("T6", "IN", at("22:00")),
    entry("T7", "IN", at("12:00", "05")),
    entry("T8", "OUT", at("12:00", "05")),
  ];
  const before = structuredClone(timeEntries);
  const expected = detect({ assignments, timeEntries });

  for (let shift = 0; shift < timeEntries.length; shift++) {
    const rotated = [...timeEntries.slice(shift), ...timeEntries.slice(0, shift)];
    for (const shuffled of [rotated, rotated.toReversed()]) {
      const actual = detect({ assignments: assignments.toReversed(), timeEntries: shuffled });
      assert.deepEqual(actual, expected);
    }
  }
  assert.deepEqual(timeEntries, before);
});

test("invalid input throws a clear error", () => {
  assert.throws(() => detect({ assignments: [{ ...morning, shiftId: "ghost" }] }), /A1 references unknown shift "ghost"/);
  assert.throws(() => detect({ asOf: "2026-03-02T06:00:00" }), /Invalid asOf/);
  assert.throws(() => detect({ timeEntries: [entry("T1", "IN", "yesterday")] }), /occurredAt of entry T1/);
  for (const value of [-1, NaN, Infinity]) {
    const policy = { ...defaultAttendancePolicy, duplicateWindowMinutes: value };
    assert.throws(() => detect({ policy }), /policy duplicateWindowMinutes/);
  }
});
