import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { PinHash } from "../src/security/pin.ts";
import type { Person } from "../src/security/roles.ts";
import type { Repository, StoredDataset } from "../src/storage/repository.ts";
import { hashPin } from "../src/security/pin.ts";
import { openSqliteRepository } from "../src/storage/sqlite-repository.ts";

export const dataset: StoredDataset = {
  sectors: [{ id: "warehouse", name: "Warehouse", minimumCoverage: 1 }],
  employees: [
    { id: "E2", name: "Bruno", sectorId: "warehouse" },
    { id: "E1", name: "Ana", sectorId: "warehouse" },
    { id: "E3", name: "Carla", sectorId: "warehouse" },
  ],
  shifts: [{ id: "morning", name: "Morning", startTime: "06:00", endTime: "14:00", toleranceMinutes: 10 }],
  assignments: [
    {
      id: "A1",
      employeeId: "E1",
      shiftId: "morning",
      date: "2026-03-02",
      startsAt: "2026-03-02T09:00:00.000Z",
      endsAt: "2026-03-02T17:00:00.000Z",
    },
  ],
  timeEntries: [
    { id: "T1", employeeId: "E1", type: "OUT", occurredAt: "2026-03-02T17:00:00.000Z", source: "test-clock" },
  ],
};

export const NOW = "2026-03-02T10:00:00.000Z";

/** E3 has none. */
export const PINS: Record<string, string> = { E1: "7394", E2: "0582" };
export const SUPERVISOR_PINS: Record<string, string> = { "SUP-001": "739164", "SUP-002": "058237" };
export const WRONG_PIN = "1111";
export const WRONG_SUPERVISOR_PIN = "111111";

export const employee = (id: string): Person => ({ role: "employee", id });
export const supervisor = (id: string): Person => ({ role: "supervisor", id });

const cheap = { cost: 1024, blockSize: 8, parallelization: 1 };
export const hashCheaply = (pin: string): Promise<PinHash> => hashPin(pin, cheap);

export const employeeHashes: [Person, PinHash][] = [];
for (const [id, pin] of Object.entries(PINS)) employeeHashes.push([employee(id), await hashCheaply(pin)]);
export const supervisorHashes: [Person, PinHash][] = [];
for (const [id, pin] of Object.entries(SUPERVISOR_PINS)) supervisorHashes.push([supervisor(id), await hashCheaply(pin)]);

/** Removed on exit, because Windows cannot remove a database that is still open. */
export function makeDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "turnos-"));
  process.on("exit", () => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** With two employees who have a PIN, and two supervisors. */
export function openMemoryRepository(t: TestContext, data: StoredDataset = dataset): Repository {
  const repository = openSqliteRepository(":memory:", { create: true });
  t.after(() => repository.close());
  repository.replaceDataset(data);
  repository.addSupervisor("Sonia Vega");
  repository.addSupervisor("Tomás Ríos");
  repository.savePinHashes([...employeeHashes, ...supervisorHashes]);
  return repository;
}
