import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { AnomalyMetrics } from "./evaluate.ts";
import { readCollection } from "../files/read-collection.ts";
import { evaluateDetection } from "./evaluate.ts";

function formatRatio(value: number | null): string {
  if (value === null) return "n/a";
  // Never let rounding turn an imperfect score into 1.000.
  return (value < 1 ? Math.min(value, 0.999) : value).toFixed(3);
}

function formatTable(metrics: AnomalyMetrics[]): string {
  const rows = [
    ["anomaly", "actual", "detected", "TP", "FP", "FN", "precision", "recall", "exact minutes"],
    ...metrics.map((item) => [
      item.anomaly,
      String(item.actual),
      String(item.detected),
      String(item.truePositives),
      String(item.falsePositives),
      String(item.falseNegatives),
      formatRatio(item.precision),
      formatRatio(item.recall),
      item.exactMinutes === null ? "-" : `${item.exactMinutes}/${item.truePositives}`,
    ]),
  ];
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  return rows
    .map((row) =>
      row
        .map((cell, column) => (column === 0 ? cell.padEnd(widths[column]) : cell.padStart(widths[column])))
        .join("  "),
    )
    .join("\n");
}

function main(): void {
  const { values } = parseArgs({ options: { data: { type: "string", default: "data" } } });
  const directory = resolve(values.data);

  const { asOf, attendance, metrics, undetectableCases } = evaluateDetection({
    shifts: readCollection(directory, "shifts.json"),
    assignments: readCollection(directory, "assignments.json"),
    timeEntries: readCollection(directory, "time-entries.json"),
    groundTruth: readCollection(directory, "ground-truth.json"),
  });

  console.log(`${attendance.records.length} assignments from ${directory}, as of ${asOf}\n`);
  console.log(formatTable(metrics));

  console.log(`\nUndetectable from the punches (included in FN): ${undetectableCases.length}`);
  for (const { assignmentId, anomaly, reason } of undetectableCases) {
    console.log(`  ${assignmentId}: ${anomaly}, but ${reason}`);
  }
  const missed = metrics.reduce((sum, item) => sum + item.falseNegatives - item.undetectable, 0);
  console.log(`Other false negatives: ${missed}`);
  console.log(`Unmatched entries: ${attendance.unmatchedEntries.length}`);
  console.log(`Records needing review: ${attendance.records.filter((record) => record.needsReview).length}`);
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
