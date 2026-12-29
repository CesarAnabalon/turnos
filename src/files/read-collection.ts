import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Reads one generated JSON array. Its records are trusted, not validated. */
export function readCollection(directory: string, name: string): any[] {
  const path = join(directory, name);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`Cannot read ${path}. Run "npm run generate" first.`, { cause: error });
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} is not valid JSON. Run "npm run generate" again.`, { cause: error });
  }
  if (!Array.isArray(value)) throw new Error(`${path} must contain a JSON array`);
  return value;
}
