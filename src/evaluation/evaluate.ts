import type { AttendancePolicy, AttendanceRecord, AttendanceResult } from "../domain/attendance.ts";
import type { Dataset, GroundTruth } from "../synthetic/generator.ts";
import { defaultAttendancePolicy, detectAttendance } from "../domain/attendance.ts";

export type AnomalyName =
  | "absence"
  | "late"
  | "early leave"
  | "overtime"
  | "missing IN"
  | "missing OUT"
  | "duplicate";

export type AnomalyMetrics = {
  anomaly: AnomalyName;
  actual: number;
  detected: number;
  truePositives: number;
  falsePositives: number;
  /** Includes the undetectable cases. */
  falseNegatives: number;
  undetectable: number;
  /** null when nothing was detected. */
  precision: number | null;
  /** null when nothing was injected. */
  recall: number | null;
  /** True positives whose minutes equal the injected ones; null if not measured in minutes. */
  exactMinutes: number | null;
};

/** A false negative that no rule could avoid, as the punches hold no trace of it. */
export type UndetectableCase = { assignmentId: string; anomaly: AnomalyName; reason: string };

export type Comparison = { metrics: AnomalyMetrics[]; undetectableCases: UndetectableCase[] };

export type Evaluation = Comparison & { asOf: string; attendance: AttendanceResult };

type Check = {
  anomaly: AnomalyName;
  actual: (truth: GroundTruth) => boolean;
  detected: (record: AttendanceRecord) => boolean;
  minutes?: { actual: (truth: GroundTruth) => number; detected: (record: AttendanceRecord) => number | null };
  /** Explains why the punches cannot reveal this case, or null if they can. */
  hiddenBecause?: (truth: GroundTruth) => string | null;
};

const minutesCheck = (
  anomaly: AnomalyName,
  field: "lateMinutes" | "earlyLeaveMinutes" | "overtimeMinutes",
  hiddenBecause: (truth: GroundTruth) => string | null,
): Check => ({
  anomaly,
  actual: (truth) => truth[field] > 0,
  detected: (record) => (record[field] ?? 0) > 0,
  minutes: { actual: (truth) => truth[field], detected: (record) => record[field] },
  hiddenBecause,
});

const withoutIn = (truth: GroundTruth): string | null => (truth.missingIn ? "IN is missing" : null);
const withoutOut = (truth: GroundTruth): string | null => (truth.missingOut ? "OUT is missing" : null);

const CHECKS: Check[] = [
  { anomaly: "absence", actual: (truth) => truth.absent, detected: (record) => record.status === "absent" },
  minutesCheck("late", "lateMinutes", withoutIn),
  minutesCheck("early leave", "earlyLeaveMinutes", withoutOut),
  minutesCheck("overtime", "overtimeMinutes", withoutOut),
  { anomaly: "missing IN", actual: (truth) => truth.missingIn, detected: (record) => record.missingIn },
  { anomaly: "missing OUT", actual: (truth) => truth.missingOut, detected: (record) => record.missingOut },
  {
    anomaly: "duplicate",
    actual: (truth) => truth.duplicatedEntry !== null,
    detected: (record) => record.duplicateEntryIds.length > 0,
  },
];

const ratio = (part: number, total: number): number | null => (total === 0 ? null : part / total);

export function compareWithGroundTruth(
  records: readonly AttendanceRecord[],
  groundTruth: readonly GroundTruth[],
): Comparison {
  const recordsById = new Map(records.map((record) => [record.assignmentId, record]));
  const truthIds = new Set(groundTruth.map((truth) => truth.assignmentId));
  if (
    recordsById.size !== records.length ||
    truthIds.size !== groundTruth.length ||
    truthIds.size !== recordsById.size
  ) {
    throw new Error("Records and ground truth must cover the same assignments, once each");
  }
  const pairs = groundTruth.map((truth) => {
    const record = recordsById.get(truth.assignmentId);
    if (!record) throw new Error(`No attendance record for assignment ${truth.assignmentId}`);
    return { truth, record };
  });

  const undetectableCases: UndetectableCase[] = [];
  const metrics = CHECKS.map((check): AnomalyMetrics => {
    let truePositives = 0;
    let falsePositives = 0;
    let falseNegatives = 0;
    let undetectable = 0;
    let exactMinutes = 0;

    for (const { truth, record } of pairs) {
      const actual = check.actual(truth);
      const detected = check.detected(record);
      if (actual && detected) {
        truePositives++;
        if (check.minutes && check.minutes.actual(truth) === check.minutes.detected(record)) exactMinutes++;
      } else if (detected) {
        falsePositives++;
      } else if (actual) {
        falseNegatives++;
        const reason = check.hiddenBecause?.(truth) ?? null;
        if (reason !== null) {
          undetectable++;
          undetectableCases.push({ assignmentId: truth.assignmentId, anomaly: check.anomaly, reason });
        }
      }
    }

    const actual = truePositives + falseNegatives;
    const detected = truePositives + falsePositives;
    return {
      anomaly: check.anomaly,
      actual,
      detected,
      truePositives,
      falsePositives,
      falseNegatives,
      undetectable,
      precision: ratio(truePositives, detected),
      recall: ratio(truePositives, actual),
      exactMinutes: check.minutes ? exactMinutes : null,
    };
  });

  return { metrics, undetectableCases };
}

export function evaluateDetection(
  data: Pick<Dataset, "shifts" | "assignments" | "timeEntries" | "groundTruth">,
  policy: AttendancePolicy = defaultAttendancePolicy,
): Evaluation {
  if (data.assignments.length === 0) throw new Error("There are no assignments to evaluate");

  // Late enough for every window to close and for no entry to be ignored.
  let latest = 0;
  for (const { endsAt } of data.assignments) {
    latest = Math.max(latest, Date.parse(endsAt) + policy.lateDepartureWindowMinutes * 60_000);
  }
  for (const { occurredAt } of data.timeEntries) latest = Math.max(latest, Date.parse(occurredAt));
  const asOf = new Date(latest).toISOString();

  const { shifts, assignments, timeEntries } = data;
  const attendance = detectAttendance({ shifts, assignments, timeEntries, asOf, policy });
  return { asOf, attendance, ...compareWithGroundTruth(attendance.records, data.groundTruth) };
}
