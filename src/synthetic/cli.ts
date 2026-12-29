import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { SyntheticConfig } from "./config.ts";
import { defaultConfig } from "./config.ts";
import { generateDataset } from "./generator.ts";

function parseInteger(name: string, value: string): number {
  if (!/^\d+$/.test(value)) throw new Error(`Invalid --${name} "${value}": expected a non-negative integer`);
  return Number(value);
}

function main(): void {
  const { values } = parseArgs({
    options: {
      seed: { type: "string" },
      days: { type: "string" },
      out: { type: "string", default: "data" },
    },
  });
  if (values.out.trim() === "") throw new Error("Invalid --out: expected a directory path");

  const config: SyntheticConfig = {
    ...defaultConfig,
    seed: values.seed === undefined ? defaultConfig.seed : parseInteger("seed", values.seed),
    days: values.days === undefined ? defaultConfig.days : parseInteger("days", values.days),
  };
  const dataset = generateDataset(config);

  const files = {
    "sectors.json": dataset.sectors,
    "employees.json": dataset.employees,
    "shifts.json": dataset.shifts,
    "assignments.json": dataset.assignments,
    "time-entries.json": dataset.timeEntries,
    "ground-truth.json": dataset.groundTruth,
  };
  const directory = resolve(values.out);
  mkdirSync(directory, { recursive: true });

  console.log(`Seed ${config.seed}, ${config.days} days from ${config.startDate}, written to ${directory}`);
  for (const [name, records] of Object.entries(files)) {
    writeFileSync(join(directory, name), `${JSON.stringify(records, null, 2)}\n`);
    console.log(`  ${name}: ${records.length}`);
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
