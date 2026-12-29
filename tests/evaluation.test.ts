import assert from "node:assert/strict";
import { test } from "node:test";
import type { AttendanceRecord } from "../src/domain/attendance.ts";
import type { AnomalyName, Comparison } from "../src/evaluation/evaluate.ts";
import type { GroundTruth } from "../src/synthetic/generator.ts";
import { compareWithGroundTruth, evaluateDetection } from "../src/evaluation/evaluate.ts";
import { defaultConfig } from "../src/synthetic/config.ts";
import { generateDataset } from "../src/synthetic/generator.ts";

const truth = (assignmentId: string, change: Partial<GroundTruth> = {}): GroundTruth => ({
  assignmentId,
  absent: false,
  lateMinutes: 0,
  earlyLeaveMinutes: 0,
  overtimeMinutes: 0,
  missingIn: false,
  missingOut: false,
  duplicatedEntry: null,
  ...change,
});

const record = (assignmentId: string, change: Partial<AttendanceRecord> = {}): AttendanceRecord => ({
  assignmentId,
  status: "completed",
  clockInAt: "2026-03-02T06:00:00.000Z",
  clockOutAt: "2026-03-02T14:00:00.000Z",
  lateMinutes: 0,
  earlyLeaveMinutes: 0,
  overtimeMinutes: 0,
  missingIn: false,
  missingOut: false,
  duplicateEntryIds: [],
  extraEntryIds: [],
  needsReview: false,
  workedMinutes: 480,
  ...change,
});

function metric(comparison: Comparison, anomaly: AnomalyName) {
  const found = comparison.metrics.find((item) => item.anomaly === anomaly);
  assert.ok(found);
  return found;
}

test("counts a deliberate false positive, false negative and wrong minutes", () => {
  const comparison = compareWithGroundTruth(
    [
      record("A1", { lateMinutes: 20 }),
      record("A2", { lateMinutes: 25 }),
      record("A3", { lateMinutes: 15 }),
      record("A4"),
      record("A5"),
    ],
    [
      truth("A1", { lateMinutes: 20 }),
      truth("A2", { lateMinutes: 30 }),
      truth("A3"),
      truth("A4", { lateMinutes: 40 }),
      truth("A5"),
    ],
  );
  assert.deepEqual(metric(comparison, "late"), {
    anomaly: "late",
    actual: 3,
    detected: 3,
    truePositives: 2,
    falsePositives: 1,
    falseNegatives: 1,
    undetectable: 0,
    precision: 2 / 3,
    recall: 2 / 3,
    exactMinutes: 1,
  });
  assert.deepEqual(comparison.undetectableCases, []);
});

test("undetectable cases are listed and still lower recall", () => {
  const comparison = compareWithGroundTruth(
    [
      record("A1", { status: "incomplete", clockInAt: null, lateMinutes: null, missingIn: true }),
      record("A2", { lateMinutes: 12 }),
    ],
    [truth("A1", { lateMinutes: 30, missingIn: true }), truth("A2", { lateMinutes: 12 })],
  );
  const late = metric(comparison, "late");
  assert.deepEqual([late.falseNegatives, late.undetectable, late.recall], [1, 1, 0.5]);
  assert.equal(metric(comparison, "missing IN").recall, 1);
  assert.deepEqual(comparison.undetectableCases, [
    { assignmentId: "A1", anomaly: "late", reason: "IN is missing" },
  ]);
});

test("zero denominators give null instead of a score", () => {
  const nothing = compareWithGroundTruth([record("A1")], [truth("A1")]);
  for (const item of nothing.metrics) assert.deepEqual([item.precision, item.recall], [null, null]);

  const falseAlarm = compareWithGroundTruth([record("A1", { status: "absent" })], [truth("A1")]);
  const absence = metric(falseAlarm, "absence");
  assert.deepEqual([absence.precision, absence.recall], [0, null]);
});

test("records and ground truth must cover the same assignments", () => {
  assert.throws(() => compareWithGroundTruth([record("A1")], []), /same assignments/);
  assert.throws(() => compareWithGroundTruth([record("A1")], [truth("A2")]), /No attendance record/);
});

test("end to end: the only misses are those the punches cannot reveal", () => {
  // Raised rates make combined anomalies, and so undetectable cases, common.
  const probabilities = {
    absence: 0.1,
    lateArrival: 0.3,
    earlyLeave: 0.2,
    overtime: 0.2,
    missingOut: 0.15,
    missingIn: 0.15,
    duplicatePunch: 0.3,
  };
  for (const seed of [1, 2, 3, 42, 2026]) {
    for (const config of [
      { ...defaultConfig, seed },
      { ...defaultConfig, seed, probabilities },
    ]) {
      const { groundTruth, ...data } = generateDataset(config);
      const evaluation = evaluateDetection({ ...data, groundTruth });
      assert.deepEqual(evaluation.attendance.unmatchedEntries, []);
      assert.ok(evaluation.attendance.records.every((item) => !item.needsReview));

      for (const item of evaluation.metrics) {
        const label = `seed ${seed}, ${item.anomaly}`;
        assert.ok(item.truePositives > 0, label);
        assert.equal(item.falsePositives, 0, label);
        assert.equal(item.falseNegatives, item.undetectable, label);
        if (item.exactMinutes !== null) assert.equal(item.exactMinutes, item.truePositives, label);
      }

      const hidden =
        groundTruth.filter((item) => item.missingIn && item.lateMinutes > 0).length +
        groundTruth.filter((item) => item.missingOut && item.earlyLeaveMinutes + item.overtimeMinutes > 0).length;
      assert.equal(evaluation.undetectableCases.length, hidden);
      if (config.probabilities === probabilities) assert.ok(hidden > 0);
    }
  }
});
