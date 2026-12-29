import assert from "node:assert/strict";
import { test } from "node:test";
import type { ShiftAssignment, TimeEntry } from "../src/domain/types.ts";
import type { SyntheticConfig } from "../src/synthetic/config.ts";
import type { Dataset, GroundTruth } from "../src/synthetic/generator.ts";
import { defaultConfig, validateConfig } from "../src/synthetic/config.ts";
import { generateDataset } from "../src/synthetic/generator.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

function configWith(change: (config: SyntheticConfig) => void): SyntheticConfig {
  const config = structuredClone(defaultConfig);
  change(config);
  return config;
}

type Case = { assignment: ShiftAssignment; truth: GroundTruth; ins: TimeEntry[]; outs: TimeEntry[] };

/** Rebuilds the assignment/punch relation from time alone, as entries carry no link. */
function matchEntries(dataset: Dataset): Case[] {
  const byEmployee = Map.groupBy(dataset.timeEntries, (entry) => entry.employeeId);
  const truths = new Map(dataset.groundTruth.map((truth) => [truth.assignmentId, truth]));
  let matched = 0;

  const cases = dataset.assignments.map((assignment) => {
    const from = Date.parse(assignment.startsAt) - HOUR_MS;
    const to = Date.parse(assignment.endsAt) + 6 * HOUR_MS;
    const entries = (byEmployee.get(assignment.employeeId) ?? []).filter((entry) => {
      const time = Date.parse(entry.occurredAt);
      return time >= from && time <= to;
    });
    matched += entries.length;
    const truth = truths.get(assignment.id);
    assert.ok(truth, `no ground truth for ${assignment.id}`);
    return {
      assignment,
      truth,
      ins: entries.filter((entry) => entry.type === "IN"),
      outs: entries.filter((entry) => entry.type === "OUT"),
    };
  });
  assert.equal(matched, dataset.timeEntries.length, "every entry belongs to exactly one assignment");
  return cases;
}

const minutesAfter = (entry: TimeEntry, planned: string): number =>
  (Date.parse(entry.occurredAt) - Date.parse(planned)) / MINUTE_MS;

const dataset = generateDataset(defaultConfig);

// Raised rates so that every anomaly and combination shows up often.
const anomalous = generateDataset(
  configWith((config) => {
    config.probabilities = {
      absence: 0.1,
      lateArrival: 0.3,
      earlyLeave: 0.2,
      overtime: 0.2,
      missingOut: 0.15,
      missingIn: 0.15,
      duplicatePunch: 0.3,
    };
  }),
);

test("the same seed gives an identical dataset", () => {
  assert.deepEqual(generateDataset(structuredClone(defaultConfig)), dataset);
});

test("a different seed gives different events for the same plan", () => {
  const other = generateDataset({ ...defaultConfig, seed: 43 });
  assert.notDeepEqual(other.timeEntries, dataset.timeEntries);
  assert.deepEqual(other.assignments, dataset.assignments);
});

test("shifts convert to UTC and night shifts end the next day", () => {
  const onFirstDay = (shiftId: string) =>
    dataset.assignments.find((item) => item.shiftId === shiftId && item.date === "2026-09-01");

  assert.equal(onFirstDay("morning")?.startsAt, "2026-09-01T09:00:00.000Z");
  assert.equal(onFirstDay("morning")?.endsAt, "2026-09-01T17:00:00.000Z");
  assert.equal(onFirstDay("night")?.startsAt, "2026-09-02T01:00:00.000Z");
  assert.equal(onFirstDay("night")?.endsAt, "2026-09-02T09:00:00.000Z");
});

test("absences have no entries and no other anomaly", () => {
  const absences = matchEntries(anomalous).filter(({ truth }) => truth.absent);
  assert.ok(absences.length > 0);
  for (const { truth, ins, outs } of absences) {
    assert.equal(ins.length + outs.length, 0);
    assert.deepEqual(truth, {
      assignmentId: truth.assignmentId,
      absent: true,
      lateMinutes: 0,
      earlyLeaveMinutes: 0,
      overtimeMinutes: 0,
      missingIn: false,
      missingOut: false,
      duplicatedEntry: null,
    });
  }
});

test("ids are unique and references resolve", () => {
  const { sectors, employees, shifts, assignments, timeEntries, groundTruth } = dataset;
  for (const collection of [sectors, employees, shifts, assignments, timeEntries]) {
    assert.equal(new Set(collection.map((item) => item.id)).size, collection.length);
  }
  const ids = (items: { id: string }[]) => new Set(items.map((item) => item.id));
  const employeeIds = ids(employees);
  assert.ok(employees.every((item) => ids(sectors).has(item.sectorId)));
  assert.ok(assignments.every((item) => employeeIds.has(item.employeeId) && ids(shifts).has(item.shiftId)));
  assert.ok(timeEntries.every((item) => employeeIds.has(item.employeeId)));
  assert.deepEqual(groundTruth.map((item) => item.assignmentId), assignments.map((item) => item.id));
});

test("entries are sorted and expose only what a clock knows", () => {
  const { timeEntries } = dataset;
  for (const [index, entry] of timeEntries.entries()) {
    assert.deepEqual(Object.keys(entry).sort(), ["employeeId", "id", "occurredAt", "source", "type"]);
    if (index === 0) continue;
    assert.ok(timeEntries[index - 1].occurredAt <= entry.occurredAt);
    assert.ok(timeEntries[index - 1].id < entry.id);
  }
});

test("ground truth matches the entries produced", () => {
  const seen = { late: 0, early: 0, overtime: 0, missingIn: 0, missingOut: 0, duplicateIn: 0, duplicateOut: 0 };

  for (const { assignment, truth, ins, outs } of matchEntries(anomalous)) {
    if (truth.absent) continue;
    assert.equal(ins.length, truth.missingIn ? 0 : truth.duplicatedEntry === "IN" ? 2 : 1);
    assert.equal(outs.length, truth.missingOut ? 0 : truth.duplicatedEntry === "OUT" ? 2 : 1);
    assert.ok(!(truth.missingIn && truth.missingOut));
    assert.ok(!(truth.earlyLeaveMinutes && truth.overtimeMinutes));

    if (ins.length > 0) {
      const arrival = minutesAfter(ins[0], assignment.startsAt);
      if (truth.lateMinutes > 0) {
        assert.equal(arrival, truth.lateMinutes);
        assert.ok(arrival > 10);
      } else {
        assert.ok(arrival <= 10);
      }
    }
    if (outs.length > 0) {
      const departure = minutesAfter(outs[0], assignment.endsAt);
      if (truth.overtimeMinutes > 0) assert.equal(departure, truth.overtimeMinutes);
      else if (truth.earlyLeaveMinutes > 0) assert.equal(departure, -truth.earlyLeaveMinutes);
      else assert.ok(Math.abs(departure) <= 10);
    }
    if (ins.length > 0 && outs.length > 0) {
      assert.ok(ins[ins.length - 1].occurredAt < outs[0].occurredAt);
    }
    for (const pair of [ins, outs]) {
      if (pair.length < 2) continue;
      const gap = minutesAfter(pair[1], pair[0].occurredAt);
      assert.ok(gap >= 1 && gap <= 4);
    }

    if (truth.lateMinutes) seen.late++;
    if (truth.earlyLeaveMinutes) seen.early++;
    if (truth.overtimeMinutes) seen.overtime++;
    if (truth.missingIn) seen.missingIn++;
    if (truth.missingOut) seen.missingOut++;
    if (truth.duplicatedEntry === "IN") seen.duplicateIn++;
    if (truth.duplicatedEntry === "OUT") seen.duplicateOut++;
  }
  for (const [name, count] of Object.entries(seen)) assert.ok(count > 0, `${name} was never exercised`);
});

test("observed rates are close to the configured ones", () => {
  const { groundTruth } = generateDataset({ ...defaultConfig, employeeCount: 60, days: 1000 });
  const attended = groundTruth.filter((truth) => !truth.absent);
  const { probabilities } = defaultConfig;

  const check = (name: string, sample: GroundTruth[], hit: (truth: GroundTruth) => boolean, expected: number) => {
    const observed = sample.filter(hit).length / sample.length;
    const standardError = Math.sqrt((expected * (1 - expected)) / sample.length);
    assert.ok(Math.abs(observed - expected) < 4 * standardError, `${name}: ${observed} vs ${expected}`);
  };
  check("absence", groundTruth, (truth) => truth.absent, probabilities.absence);
  check("lateArrival", attended, (truth) => truth.lateMinutes > 0, probabilities.lateArrival);
  check("earlyLeave", attended, (truth) => truth.earlyLeaveMinutes > 0, probabilities.earlyLeave);
  check("overtime", attended, (truth) => truth.overtimeMinutes > 0, probabilities.overtime);
  check("missingOut", attended, (truth) => truth.missingOut, probabilities.missingOut);
  check("missingIn", attended, (truth) => truth.missingIn, probabilities.missingIn);
  check("duplicatePunch", attended, (truth) => truth.duplicatedEntry !== null, probabilities.duplicatePunch);
});

test("zero probabilities give exactly one IN and one OUT per assignment", () => {
  const clean = generateDataset(
    configWith((config) => {
      for (const name of Object.keys(config.probabilities) as (keyof SyntheticConfig["probabilities"])[]) {
        config.probabilities[name] = 0;
      }
    }),
  );
  for (const { ins, outs } of matchEntries(clean)) {
    assert.equal(ins.length, 1);
    assert.equal(outs.length, 1);
  }
});

test("no employee has overlapping assignments", () => {
  const lastEnd = new Map<string, string>();
  for (const { employeeId, startsAt, endsAt } of dataset.assignments) {
    assert.ok((lastEnd.get(employeeId) ?? "") <= startsAt);
    lastEnd.set(employeeId, endsAt);
  }
});

test("the default plan meets minimum coverage per sector, shift and day", () => {
  const sectorOf = new Map(dataset.employees.map((employee) => [employee.id, employee.sectorId]));
  const planned = Map.groupBy(
    dataset.assignments,
    (item) => `${item.date}/${sectorOf.get(item.employeeId)}/${item.shiftId}`,
  );
  const dates = new Set(dataset.assignments.map((item) => item.date));
  assert.equal(dates.size, defaultConfig.days);
  for (const date of dates) {
    for (const sector of dataset.sectors) {
      for (const shift of dataset.shifts) {
        const count = planned.get(`${date}/${sector.id}/${shift.id}`)?.length ?? 0;
        assert.ok(count >= sector.minimumCoverage, `${date} ${sector.id} ${shift.id}: ${count}`);
      }
    }
  }
});

test("invalid configs are rejected with a clear error", () => {
  const cases: [string, (config: SyntheticConfig) => void, RegExp][] = [
    ["probability above 1", (c) => { c.probabilities.absence = 1.1; }, /probability absence/],
    ["negative probability", (c) => { c.probabilities.overtime = -0.1; }, /probability overtime/],
    ["NaN probability", (c) => { c.probabilities.missingIn = NaN; }, /probability missingIn/],
    ["exclusive probabilities above 1", (c) => { c.probabilities.missingIn = 0.99; }, /missingIn \+ missingOut/],
    ["zero days", (c) => { c.days = 0; }, /days/],
    ["fractional days", (c) => { c.days = 1.5; }, /days/],
    ["zero employees", (c) => { c.employeeCount = 0; }, /employeeCount/],
    ["malformed date", (c) => { c.startDate = "01-09-2026"; }, /Invalid date/],
    ["impossible date", (c) => { c.startDate = "2026-02-30"; }, /Invalid date/],
    ["malformed time", (c) => { c.shifts[0].startTime = "24:00"; }, /Invalid time/],
    ["inverted range", (c) => { c.minutes.overtime = { min: 90, max: 30 }; }, /range minutes\.overtime/],
    ["jitter beyond tolerance", (c) => { c.minutes.arrivalJitter.max = 11; }, /arrivalJitter/],
    ["lateness within tolerance", (c) => { c.minutes.lateness.min = 10; }, /lateness/],
    ["OUT before IN", (c) => { c.minutes.earlyLeave.max = 420; }, /before or at IN/],
    ["OUT after the next IN", (c) => { c.minutes.overtime.max = 960; }, /next day's IN/],
  ];
  assert.doesNotThrow(() => validateConfig(defaultConfig));
  for (const [name, change, message] of cases) {
    assert.throws(() => generateDataset(configWith(change)), message, name);
  }
});
