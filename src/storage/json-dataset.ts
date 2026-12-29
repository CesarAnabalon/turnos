import { readCollection } from "../files/read-collection.ts";
import type { StoredDataset } from "./repository.ts";

/** Reads the generated files. Ground truth is deliberately not one of them. */
export function readJsonDataset(directory: string): StoredDataset {
  return {
    sectors: readCollection(directory, "sectors.json"),
    employees: readCollection(directory, "employees.json"),
    shifts: readCollection(directory, "shifts.json"),
    assignments: readCollection(directory, "assignments.json"),
    timeEntries: readCollection(directory, "time-entries.json"),
  };
}
