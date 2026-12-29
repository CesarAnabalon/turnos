import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationInput } from "../src/domain/operation.ts";
import type { Employee, Sector, Shift, ShiftAssignment, TimeEntry } from "../src/domain/types.ts";
import { getOperationSnapshot } from "../src/domain/operation.ts";

const sectors: Sector[] = [{ id: "warehouse", name: "Warehouse", minimumCoverage: 1 }];
const shifts: Shift[] = [
  { id: "morning", name: "Morning", startTime: "06:00", endTime: "14:00", toleranceMinutes: 10 },
  { id: "afternoon", name: "Afternoon", startTime: "14:00", endTime: "22:00", toleranceMinutes: 10 },
];
const employees: Employee[] = [
  { id: "E1", name: "Ana", sectorId: "warehouse" },
  { id: "E2", name: "Bruno", sectorId: "warehouse" },
];

const at = (time: string): string => `2026-03-02T${time}:00.000Z`;

const assign = (id: string, employeeId: string, shiftId: "morning" | "afternoon"): ShiftAssignment => ({
  id,
  employeeId,
  shiftId,
  date: "2026-03-02",
  startsAt: at(shiftId === "morning" ? "06:00" : "14:00"),
  endsAt: at(shiftId === "morning" ? "14:00" : "22:00"),
});

let entryCount = 0;
const punch = (employeeId: string, type: "IN" | "OUT", time: string): TimeEntry => ({
  id: `T${++entryCount}`,
  employeeId,
  type,
  occurredAt: at(time),
  source: "test-clock",
});

const anaMorning = assign("A1", "E1", "morning");

const snapshot = (asOf: string, timeEntries: TimeEntry[] = [], change: Partial<OperationInput> = {}) =>
  getOperationSnapshot({
    sectors,
    employees,
    shifts,
    assignments: [anaMorning],
    timeEntries,
    asOf: at(asOf),
    ...change,
  });

/** Everything that matters about Ana's morning at one instant. */
function look(asOf: string, timeEntries: TimeEntry[] = []) {
  const [sector] = snapshot(asOf, timeEntries).sectors;
  return [sector.people[0]?.state ?? null, sector.present, sector.planned, sector.coverage];
}

test("without punches, boundaries fall at start, tolerance and end", () => {
  assert.deepEqual(look("05:59"), [null, 0, 0, "under-minimum"]);
  assert.deepEqual(look("06:00"), ["expected", 0, 1, "starting"]);
  assert.deepEqual(look("06:10"), ["expected", 0, 1, "starting"]);
  assert.deepEqual(look("06:11"), ["not-arrived", 0, 1, "under-minimum"]);
  assert.deepEqual(look("13:59"), ["not-arrived", 0, 1, "under-minimum"]);
  assert.deepEqual(look("14:00"), [null, 0, 0, "under-minimum"]);
});

test("an open IN is arrived-early, then present, then past-end without counting", () => {
  const entries = [punch("E1", "IN", "05:50")];
  assert.deepEqual(look("05:55", entries), ["arrived-early", 0, 0, "under-minimum"]);
  assert.deepEqual(look("06:00", entries), ["present", 1, 1, "covered"]);
  assert.deepEqual(look("13:59", entries), ["present", 1, 1, "covered"]);
  assert.deepEqual(look("14:00", entries), ["past-end", 0, 0, "under-minimum"]);
  assert.deepEqual(look("17:59", entries), ["past-end", 0, 0, "under-minimum"]);
  assert.deepEqual(look("18:00", entries), [null, 0, 0, "under-minimum"]);
});

test("someone who punched OUT during the shift has left and does not count", () => {
  const entries = [punch("E1", "IN", "06:00"), punch("E1", "OUT", "12:00")];
  assert.deepEqual(look("11:59", entries), ["present", 1, 1, "covered"]);
  assert.deepEqual(look("12:00", entries), ["left", 0, 1, "under-minimum"]);
  assert.deepEqual(look("14:00", entries), [null, 0, 0, "under-minimum"]);
});

test("an OUT without IN has its own state until the window closes", () => {
  const entries = [punch("E1", "OUT", "13:55")];
  assert.deepEqual(look("13:54", entries), ["not-arrived", 0, 1, "under-minimum"]);
  assert.deepEqual(look("13:55", entries), ["out-without-in", 0, 1, "under-minimum"]);
  assert.deepEqual(look("14:30", entries), ["out-without-in", 0, 0, "under-minimum"]);
  assert.deepEqual(look("18:00", entries), [null, 0, 0, "under-minimum"]);
});

test("person details", () => {
  const [late] = snapshot("07:00", [punch("E1", "IN", "06:30")]).sectors[0].people;
  assert.deepEqual(late, {
    assignmentId: "A1",
    employeeId: "E1",
    name: "Ana",
    shiftId: "morning",
    shiftName: "Morning",
    startsAt: at("06:00"),
    endsAt: at("14:00"),
    state: "present",
    clockInAt: at("06:30"),
    clockOutAt: null,
    lateMinutes: 30,
    minutesSinceStart: null,
    needsReview: false,
  });
  assert.equal(snapshot("06:25").sectors[0].people[0].minutesSinceStart, 25);

  const repeated = [punch("E1", "IN", "06:00"), punch("E1", "IN", "06:30")];
  assert.equal(snapshot("07:00", repeated).sectors[0].people[0].needsReview, true);
});

test("coverage is starting only while expected people could reach the minimum", () => {
  const coverage = (minimumCoverage: number, asOf: string, entries: TimeEntry[] = []) =>
    snapshot(asOf, entries, {
      sectors: [{ ...sectors[0], minimumCoverage }],
      assignments: [anaMorning, assign("A2", "E2", "morning")],
    }).sectors[0].coverage;
  const anaIn = [punch("E1", "IN", "06:00")];

  assert.equal(coverage(2, "06:05", anaIn), "starting");
  assert.equal(coverage(2, "06:11", anaIn), "under-minimum");
  assert.equal(coverage(3, "06:05", anaIn), "under-minimum");
  assert.equal(coverage(1, "06:11", anaIn), "covered");
  assert.equal(coverage(0, "06:11"), "covered");
});

test("at a handover only the incoming shift counts", () => {
  const assignments = [anaMorning, assign("A2", "E2", "afternoon")];
  const entries = [punch("E1", "IN", "06:00"), punch("E2", "IN", "13:55"), punch("E1", "OUT", "14:04")];
  const states = (asOf: string) => {
    const [sector] = snapshot(asOf, entries, { assignments }).sectors;
    return [sector.present, sector.planned, sector.people.map((person) => `${person.name} ${person.state}`)];
  };
  assert.deepEqual(states("13:59"), [1, 1, ["Ana present", "Bruno arrived-early"]]);
  assert.deepEqual(states("14:00"), [1, 1, ["Ana past-end", "Bruno present"]]);
  assert.deepEqual(states("14:04"), [1, 1, ["Bruno present"]]);
});

test("one person working consecutive shifts is present in the second one", () => {
  const assignments = [anaMorning, assign("A2", "E1", "afternoon")];
  const entries = [punch("E1", "IN", "06:00"), punch("E1", "OUT", "14:00"), punch("E1", "IN", "14:01")];
  const result = snapshot("14:01", entries, { assignments });
  assert.deepEqual(result.sectors[0].people.map((person) => [person.assignmentId, person.state]), [["A2", "present"]]);
});

test("totals and order are deterministic, problems first", () => {
  const input: OperationInput = {
    sectors: [...sectors, { id: "production", name: "Production", minimumCoverage: 1 }],
    employees: [
      ...employees,
      { id: "E3", name: "Carla", sectorId: "production" },
      { id: "E4", name: "Diego", sectorId: "warehouse" },
    ],
    shifts,
    assignments: [
      anaMorning,
      assign("A2", "E2", "morning"),
      assign("A3", "E3", "morning"),
      assign("A4", "E4", "morning"),
    ],
    timeEntries: [punch("E1", "IN", "06:00"), punch("E4", "IN", "06:00"), punch("E4", "OUT", "06:20")],
    asOf: at("07:00"),
  };
  const result = getOperationSnapshot(input);
  assert.deepEqual(result.totals, { planned: 4, present: 1, expected: 0, notArrived: 2, sectorsUnderMinimum: 1 });
  assert.deepEqual(result.sectors.map((sector) => sector.name), ["Production", "Warehouse"]);
  assert.deepEqual(result.sectors[1].people.map((person) => person.name), ["Bruno", "Diego", "Ana"]);

  const reversed = getOperationSnapshot({
    ...input,
    sectors: input.sectors.toReversed(),
    employees: input.employees.toReversed(),
    shifts: shifts.toReversed(),
    assignments: input.assignments.toReversed(),
    timeEntries: input.timeEntries.toReversed(),
  });
  assert.deepEqual(reversed, result);
});

test("dangling references throw a clear error", () => {
  assert.throws(() => snapshot("07:00", [], { employees: [] }), /A1 references unknown employee "E1"/);
  assert.throws(() => snapshot("07:00", [], { sectors: [] }), /E1 references unknown sector "warehouse"/);
});
