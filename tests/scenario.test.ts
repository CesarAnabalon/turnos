import assert from "node:assert/strict";
import { test } from "node:test";
import type { ScenarioInput } from "../src/domain/scenario.ts";
import type { Employee, Sector, Shift, ShiftAssignment } from "../src/domain/types.ts";
import { simulateAbsences } from "../src/domain/scenario.ts";
import { defaultConfig } from "../src/synthetic/config.ts";
import { generateDataset } from "../src/synthetic/generator.ts";

const sectors: Sector[] = [
  { id: "warehouse", name: "Warehouse", minimumCoverage: 1 },
  { id: "production", name: "Production", minimumCoverage: 2 },
];
// Local time is UTC-3.
const shifts: Shift[] = [
  { id: "night", name: "Night", startTime: "22:00", endTime: "06:00", toleranceMinutes: 10 },
  { id: "morning", name: "Morning", startTime: "06:00", endTime: "14:00", toleranceMinutes: 10 },
];
const employees: Employee[] = [
  { id: "E1", name: "Ana", sectorId: "warehouse" },
  { id: "E2", name: "Bruno", sectorId: "warehouse" },
  { id: "E3", name: "Carla", sectorId: "warehouse" },
  { id: "E4", name: "Diego", sectorId: "production" },
  { id: "E5", name: "Elena", sectorId: "production" },
];

const assign = (id: string, employeeId: string, shiftId: "morning" | "night", day: number): ShiftAssignment => {
  const instant = (dayOfMonth: number, hour: string) => `2026-03-0${dayOfMonth}T${hour}:00:00.000Z`;
  return {
    id,
    employeeId,
    shiftId,
    date: `2026-03-0${day}`,
    startsAt: shiftId === "morning" ? instant(day, "09") : instant(day + 1, "01"),
    endsAt: shiftId === "morning" ? instant(day, "17") : instant(day + 1, "09"),
  };
};

// March 3rd: warehouse has two in the morning and one at night; production has one, below its minimum.
const input: ScenarioInput = {
  sectors,
  employees,
  shifts,
  assignments: [
    assign("A1", "E1", "morning", 3),
    assign("A2", "E2", "morning", 3),
    assign("A3", "E3", "night", 3),
    assign("A4", "E4", "morning", 3),
    assign("A5", "E5", "night", 2),
  ],
  date: "2026-03-03",
  absentEmployeeIds: [],
  asOf: "2026-03-02T12:00:00.000Z",
  utcOffsetMinutes: -180,
};

const simulate = (change: Partial<ScenarioInput> = {}) => simulateAbsences({ ...input, ...change });

function slotOf(result: ReturnType<typeof simulate>, sectorId: string, shiftId: string) {
  const slot = result.slots.find((item) => item.sectorId === sectorId && item.shiftId === shiftId);
  assert.ok(slot, `no slot for ${sectorId} ${shiftId}`);
  return slot;
}

test("without absences the projection equals the plan, in a fixed order", () => {
  const result = simulate();
  assert.deepEqual(
    result.slots.map((slot) => [slot.shiftId, slot.sectorId, slot.planned, slot.projected, slot.outcome]),
    [
      ["morning", "production", 1, 1, "already-uncovered"],
      ["morning", "warehouse", 2, 2, "covered"],
      ["night", "production", 0, 0, "already-uncovered"],
      ["night", "warehouse", 1, 1, "covered"],
    ],
  );
  assert.deepEqual(result.totals, { newlyUncovered: 0, alreadyUncovered: 2, atLimit: 1, absencesApplied: 0 });
  assert.deepEqual(result.excludedShifts, []);
  assert.deepEqual(result.absencesWithoutEffect, []);
});

test("one absence can leave a slot at the limit", () => {
  const result = simulate({ absentEmployeeIds: ["E1"] });
  assert.deepEqual(slotOf(result, "warehouse", "morning"), {
    sectorId: "warehouse",
    sectorName: "Warehouse",
    shiftId: "morning",
    shiftName: "Morning",
    startsAt: "2026-03-03T09:00:00.000Z",
    minimumCoverage: 1,
    planned: 2,
    projected: 1,
    marginBefore: 1,
    marginAfter: 0,
    coveredBefore: true,
    coveredAfter: true,
    atLimit: true,
    outcome: "covered",
    people: [
      { employeeId: "E1", name: "Ana", absent: true },
      { employeeId: "E2", name: "Bruno", absent: false },
    ],
  });
  assert.deepEqual(result.totals, { newlyUncovered: 0, alreadyUncovered: 2, atLimit: 2, absencesApplied: 1 });
});

test("one absence can uncover a slot", () => {
  const result = simulate({ absentEmployeeIds: ["E3"] });
  const slot = slotOf(result, "warehouse", "night");
  assert.deepEqual(
    [slot.outcome, slot.coveredBefore, slot.coveredAfter, slot.marginBefore, slot.marginAfter, slot.atLimit],
    ["newly-uncovered", true, false, 0, -1, false],
  );
  assert.equal(slotOf(result, "warehouse", "morning").outcome, "covered");
  assert.equal(result.totals.newlyUncovered, 1);
});

test("a slot already below its minimum is not blamed on the absence", () => {
  const result = simulate({ absentEmployeeIds: ["E4"] });
  const slot = slotOf(result, "production", "morning");
  assert.deepEqual([slot.outcome, slot.marginBefore, slot.marginAfter], ["already-uncovered", -1, -2]);
  assert.deepEqual([result.totals.newlyUncovered, result.totals.absencesApplied], [0, 1]);
});

test("a night shift belongs to the date it starts", () => {
  assert.equal(slotOf(simulate(), "warehouse", "night").startsAt, "2026-03-04T01:00:00.000Z");
  assert.equal(slotOf(simulate({ date: "2026-03-04" }), "warehouse", "night").planned, 0);
  assert.deepEqual(
    slotOf(simulate({ date: "2026-03-02" }), "production", "night").people.map((person) => person.name),
    ["Elena"],
  );
});

test("shifts starting at or before asOf are excluded and reported", () => {
  const before = simulate({ asOf: "2026-03-03T08:59:59.999Z" });
  assert.equal(before.slots.length, 4);

  const atStart = simulate({ asOf: "2026-03-03T09:00:00.000Z", absentEmployeeIds: ["E1", "E3"] });
  assert.deepEqual(atStart.excludedShifts, [
    { shiftId: "morning", shiftName: "Morning", startsAt: "2026-03-03T09:00:00.000Z" },
  ]);
  assert.deepEqual([...new Set(atStart.slots.map((slot) => slot.shiftId))], ["night"]);
  assert.deepEqual(atStart.absencesWithoutEffect, [{ employeeId: "E1", name: "Ana", reason: "already-started" }]);
  assert.equal(atStart.totals.absencesApplied, 1);
});

test("a shift with nobody planned is placed in time through the UTC offset", () => {
  const empty = { assignments: [], asOf: "2026-03-03T09:00:00.000Z" };
  assert.deepEqual(simulate(empty).excludedShifts.map((shift) => shift.shiftId), ["morning"]);
  assert.deepEqual(simulate(empty).slots.map((slot) => [slot.shiftId, slot.planned]), [["night", 0], ["night", 0]]);
  assert.deepEqual(simulate({ ...empty, utcOffsetMinutes: -240 }).excludedShifts, []);
});

test("an absence of someone not planned that day has no effect and is reported", () => {
  const result = simulate({ absentEmployeeIds: ["E5"] });
  assert.deepEqual(result.absencesWithoutEffect, [{ employeeId: "E5", name: "Elena", reason: "not-planned" }]);
  assert.deepEqual(result.slots, simulate().slots);
  assert.equal(result.totals.absencesApplied, 0);
});

test("repeated ids count once", () => {
  assert.deepEqual(simulate({ absentEmployeeIds: ["E1", "E1"] }), simulate({ absentEmployeeIds: ["E1"] }));
});

test("invalid scenario input is rejected", () => {
  assert.throws(() => simulate({ absentEmployeeIds: ["E9"] }), /Unknown employee "E9"/);
  assert.throws(() => simulate({ date: "03/03/2026" }), /Invalid date/);
  assert.throws(() => simulate({ asOf: "now" }), /Invalid asOf/);
  assert.throws(() => simulate({ employees: employees.slice(1) }), /A1 references unknown employee/);
});

test("scenario inputs are never modified and their order does not matter", () => {
  const deepFreeze = <T>(value: T): T => {
    if (typeof value === "object" && value !== null) Object.values(Object.freeze(value)).forEach(deepFreeze);
    return value;
  };
  const absentEmployeeIds = ["E5", "E3", "E1"];
  const frozen = deepFreeze(structuredClone({ ...input, absentEmployeeIds }));
  const expected = simulateAbsences(frozen);
  assert.deepEqual(expected, simulate({ absentEmployeeIds }));
  assert.deepEqual(
    simulate({
      sectors: sectors.toReversed(),
      employees: employees.toReversed(),
      shifts: shifts.toReversed(),
      assignments: input.assignments.toReversed(),
      absentEmployeeIds: absentEmployeeIds.toReversed(),
    }),
    expected,
  );
});

test("on generated data, planned per slot equals the assignments of every date", () => {
  const data = generateDataset(defaultConfig);
  const sectorOf = new Map(data.employees.map((employee) => [employee.id, employee.sectorId]));
  for (const date of new Set(data.assignments.map((assignment) => assignment.date))) {
    const { slots } = simulateAbsences({
      sectors: data.sectors,
      employees: data.employees,
      shifts: data.shifts,
      assignments: data.assignments,
      date,
      absentEmployeeIds: [],
      asOf: "2026-01-01T00:00:00.000Z",
      utcOffsetMinutes: defaultConfig.utcOffsetMinutes,
    });
    assert.equal(slots.length, data.sectors.length * data.shifts.length);
    for (const slot of slots) {
      const expected = data.assignments.filter(
        (item) =>
          item.date === date && item.shiftId === slot.shiftId && sectorOf.get(item.employeeId) === slot.sectorId,
      ).length;
      assert.deepEqual([slot.planned, slot.projected], [expected, expected]);
    }
  }
});
