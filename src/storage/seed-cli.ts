import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { readJsonDataset } from "./json-dataset.ts";
import { getDatabasePath } from "./location.ts";
import { openSqliteRepository } from "./sqlite-repository.ts";

try {
  const { values } = parseArgs({ options: { reset: { type: "boolean", default: false } } });
  const dataset = readJsonDataset(resolve("data"));
  const path = getDatabasePath();
  const repository = openSqliteRepository(path, { create: true });
  try {
    repository.replaceDataset(dataset, { discardRecords: values.reset });
  } finally {
    repository.close();
  }
  console.log(`Seeded ${path}`);
  for (const [name, records] of Object.entries(dataset)) console.log(`  ${name}: ${records.length}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
