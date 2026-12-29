import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { PinHash } from "../security/pin.ts";
import type { Person, Role } from "../security/roles.ts";
import type { Repository } from "./repository.ts";
import { generatePin, hashPin } from "../security/pin.ts";
import { PIN_LENGTHS } from "../security/roles.ts";
import { getDatabasePath, getDemoPinsPath } from "./location.ts";
import { openSqliteRepository } from "./sqlite-repository.ts";

type NamedPerson = Person & { name: string };
type DemoPin = { role: Role; id: string; name: string; pin: string };
/** Written before there were supervisors. */
type OldDemoPin = { employeeId: string; name: string; pin: string };

const keyOf = ({ role, id }: Person): string => `${role}:${id}`;

function readDemoPins(path: string): DemoPin[] {
  if (!existsSync(path)) return [];
  const items: (DemoPin | OldDemoPin)[] = JSON.parse(readFileSync(path, "utf8"));
  return items.map((item) =>
    "role" in item ? item : { role: "employee", id: item.employeeId, name: item.name, pin: item.pin },
  );
}

async function assignPins(repository: Repository, people: NamedPerson[], path: string): Promise<void> {
  const created = people.map(({ role, id, name }): DemoPin => ({ role, id, name, pin: generatePin(PIN_LENGTHS[role]) }));
  const hashes: [Person, PinHash][] = [];
  for (const { role, id, pin } of created) hashes.push([{ role, id }, await hashPin(pin)]);

  const replaced = new Set(created.map(keyOf));
  const kept = readDemoPins(path).filter((item) => !replaced.has(keyOf(item)) && repository.getPinHash(item) !== null);
  const pins = [...kept, ...created].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : 1));
  // The file goes first: if saving fails, running the command again creates new PINs.
  writeFileSync(path, `${JSON.stringify(pins, null, 2)}\n`, { mode: 0o600 });
  repository.savePinHashes(hashes);
}

async function main([command, id, ...rest]: string[]): Promise<void> {
  const isDemo = command === "demo" && id === undefined;
  const isReset = command === "reset" && id !== undefined && rest.length === 0;
  if (!isDemo && !isReset) throw new Error("Usage: npm run pins:demo, or npm run pins:reset -- EMP-001 (or SUP-001)");

  const repository = openSqliteRepository(getDatabasePath());
  try {
    const { employees } = repository.getPlan();
    if (employees.length === 0) throw new Error('The database is empty. Run "npm run db:seed" first.');
    const people: NamedPerson[] = [
      ...employees.map((employee) => ({ role: "employee" as const, id: employee.id, name: employee.name })),
      ...repository.getSupervisors().map((supervisor) => ({ role: "supervisor" as const, ...supervisor })),
    ];
    const path = getDemoPinsPath();

    if (isDemo) {
      const pending = people.filter((person) => repository.getPinHash(person) === null);
      if (pending.length === 0) {
        console.log("Everyone already has a PIN. Nothing was changed.");
        return;
      }
      await assignPins(repository, pending, path);
      console.log(`Created ${pending.length} PINs. They are listed in ${path}`);
      return;
    }

    const matches = people.filter((person) => person.id === id);
    if (matches.length !== 1) throw new Error(`${matches.length === 0 ? "Unknown" : "Ambiguous"} person "${id}"`);
    await assignPins(repository, matches, path);
    console.log(`Replaced the PIN of ${id} and closed their sessions. It is listed in ${path}`);
  } finally {
    repository.close();
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
