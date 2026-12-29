import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { NewCorrection } from "../src/storage/repository.ts";
import { generatePin, hashPin, isPin, verifyPin } from "../src/security/pin.ts";
import { readJsonDataset } from "../src/storage/json-dataset.ts";
import { openSqliteRepository } from "../src/storage/sqlite-repository.ts";
import {
  NOW,
  PINS,
  SUPERVISOR_PINS,
  WRONG_PIN,
  dataset,
  employee,
  employeeHashes,
  makeDirectory,
  openMemoryRepository,
  supervisor,
  supervisorHashes,
} from "./fixtures.ts";

const LIMIT = { maxFailures: 5, lockMs: 300_000 };
const punch = { employeeId: "E1", type: "IN", occurredAt: NOW } as const;
const FILES = {
  "sectors.json": dataset.sectors,
  "employees.json": dataset.employees,
  "shifts.json": dataset.shifts,
  "assignments.json": dataset.assignments,
  "time-entries.json": dataset.timeEntries,
};

function openFile(t: TestContext) {
  const path = join(makeDirectory(), "test.db");
  const repository = openSqliteRepository(path, { create: true });
  repository.replaceDataset(dataset);
  const raw = new DatabaseSync(path);
  t.after(() => raw.close());
  return { path, repository, raw };
}

test("the plan and the entries come back as they were stored, in order", (t) => {
  const repository = openMemoryRepository(t);
  const { timeEntries, ...plan } = dataset;
  assert.deepEqual(repository.getPlan(), plan);
  assert.deepEqual(repository.getTimeEntries(), timeEntries);
});

test("the database uses WAL, STRICT tables and foreign keys", (t) => {
  const { repository, raw } = openFile(t);
  t.after(() => repository.close());
  assert.equal(raw.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  assert.equal(raw.prepare("PRAGMA user_version").get()?.user_version, 2);
  const tables = raw.prepare("SELECT name, strict FROM pragma_table_list WHERE type = 'table'").all();
  const own = tables.filter(({ name }) => !String(name).startsWith("sqlite_"));
  assert.equal(own.length, 12);
  assert.ok(own.every(({ strict }) => strict === 1));
  assert.throws(() => repository.addManualEntry({ ...punch, employeeId: "E9" }, []), /FOREIGN KEY/);
});

test("time entries and superseded entries are append-only", (t) => {
  const { repository, raw } = openFile(t);
  t.after(() => repository.close());
  repository.addManualEntry(punch, ["T1"]);
  for (const sql of [
    "UPDATE time_entries SET type = 'IN'",
    "DELETE FROM time_entries WHERE id = 'T1'",
    "INSERT OR REPLACE INTO time_entries VALUES ('T1', 'E1', 'IN', '2026-03-02T09:00:00.000Z', 'x')",
    "UPDATE superseded_entries SET superseded_by = 'T1'",
    "DELETE FROM superseded_entries",
    "INSERT OR REPLACE INTO superseded_entries VALUES ('T1', 'T1')",
  ]) {
    assert.throws(() => raw.exec(sql), /append-only/, sql);
  }
  assert.equal(raw.prepare("SELECT type FROM time_entries WHERE id = 'T1'").get()?.type, "OUT");
});

test("superseding hides an entry without removing it", (t) => {
  const { repository, raw } = openFile(t);
  t.after(() => repository.close());
  const entry = repository.addManualEntry(punch, ["T1"]);
  assert.deepEqual(entry, { id: "MANUAL-000001", ...punch, source: "manual" });
  assert.deepEqual(repository.getTimeEntries(), [entry]);
  assert.equal(raw.prepare("SELECT COUNT(*) AS count FROM time_entries").get()?.count, 2);
  assert.deepEqual({ ...raw.prepare("SELECT * FROM superseded_entries").get() }, {
    entry_id: "T1",
    superseded_by: entry.id,
  });
});

test("a manual punch is rolled back if superseding fails", (t) => {
  const repository = openMemoryRepository(t);
  assert.throws(() => repository.addManualEntry(punch, ["T1", "missing"]), /FOREIGN KEY/);
  assert.deepEqual(repository.getTimeEntries(), dataset.timeEntries);
  assert.equal(repository.getLatestRecordedInstant(), null);
  assert.equal(repository.addManualEntry(punch, []).id, "MANUAL-000001");
});

test("punches, PINs and locks survive reopening, and ids continue", (t) => {
  const { path, repository } = openFile(t);
  repository.savePinHashes(employeeHashes);
  repository.addManualEntry(punch, ["T1"]);
  for (let index = 0; index < 5; index++) repository.beginSignInAttempt(employee("E1"), 1000, LIMIT);
  repository.close();

  const reopened = openSqliteRepository(path);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.getTimeEntries().map(({ id }) => id), ["MANUAL-000001"]);
  assert.equal(reopened.getLatestRecordedInstant(), NOW);
  assert.notEqual(reopened.getPinHash(employee("E1")), null);
  assert.deepEqual(reopened.beginSignInAttempt(employee("E1"), 2000, LIMIT), { allowed: false, lockedUntil: 301_000 });
  assert.equal(reopened.addManualEntry({ ...punch, type: "OUT" }, []).id, "MANUAL-000002");
});

test("a missing or foreign database is refused", () => {
  const directory = makeDirectory();
  const missing = join(directory, "missing.db");
  assert.throws(() => openSqliteRepository(missing), /does not exist.*npm run db:seed/);
  assert.equal(existsSync(missing), false);

  const foreign = join(directory, "foreign.db");
  const other = new DatabaseSync(foreign);
  other.exec("CREATE TABLE something (id INTEGER)");
  other.close();
  assert.throws(() => openSqliteRepository(foreign, { create: true }), /schema version 0/);
});

test("seeding refuses to lose manual punches or PINs unless told to", (t) => {
  const repository = openMemoryRepository(t, dataset);
  assert.throws(() => repository.replaceDataset(dataset), /0 manual punches, 0 corrections, 4 PINs, 2 supervisors.*--reset/);
  repository.addManualEntry(punch, ["T1"]);
  assert.throws(() => repository.replaceDataset(dataset), /1 manual punches, 0 corrections, 4 PINs/);
  assert.equal(repository.getTimeEntries().length, 1);

  repository.replaceDataset(dataset, { discardRecords: true });
  assert.deepEqual(repository.getTimeEntries(), dataset.timeEntries);
  assert.equal(repository.getPinHash(employee("E1")), null);
});

test("a failed seed leaves the previous content", (t) => {
  const repository = openMemoryRepository(t);
  const broken = { ...dataset, employees: [{ id: "E1", name: "Ana", sectorId: "missing" }] };
  assert.throws(() => repository.replaceDataset(broken, { discardRecords: true }), /FOREIGN KEY/);
  assert.deepEqual(repository.getTimeEntries(), dataset.timeEntries);
  assert.notEqual(repository.getPinHash(employee("E1")), null);
});

test("PINs are salted, verified and never stored in plain text", async (t) => {
  const [first, second] = [await hashPin(PINS.E1), await hashPin(PINS.E1)];
  assert.notDeepEqual(first.salt, second.salt);
  assert.notDeepEqual(first.hash, second.hash);
  assert.equal(await verifyPin(PINS.E1, first), true);
  assert.equal(await verifyPin(WRONG_PIN, first), false);
  for (const invalid of ["123", "12345", "12a4", " 1234", "1234\n", "١٢٣٤", 1234, null]) assert.equal(isPin(invalid, 4), false);
  assert.ok(Array.from({ length: 200 }, () => generatePin(4)).every((pin) => isPin(pin, 4)));

  const { path, repository } = openFile(t);
  t.after(() => repository.close());
  repository.savePinHashes([[employee("E1"), first]]);
  const stored = repository.getPinHash(employee("E1"));
  assert.ok(stored);
  assert.equal(await verifyPin(PINS.E1, stored), true);
  const directory = join(path, "..");
  const files = readdirSync(directory);
  assert.ok(files.includes("test.db"));
  for (const file of files) assert.equal(readFileSync(join(directory, file)).includes(PINS.E1), false, file);
});

test("the JSON files load without ground truth and a missing one is named", () => {
  const directory = makeDirectory();
  assert.throws(() => readJsonDataset(directory), /Cannot read .*sectors\.json.*npm run generate/);
  for (const [name, records] of Object.entries(FILES)) writeFileSync(join(directory, name), JSON.stringify(records));
  assert.deepEqual(readJsonDataset(directory), dataset);
});

test("the commands seed, create PINs without printing them, and replace one", async () => {
  const directory = makeDirectory();
  const database = join(directory, "private", "turnos.db");
  mkdirSync(join(directory, "data"));
  for (const [name, records] of Object.entries(FILES)) {
    writeFileSync(join(directory, "data", name), JSON.stringify(records));
  }
  const run = (script: string, ...args: string[]) => {
    const path = fileURLToPath(new URL(`../src/${script}`, import.meta.url));
    const env = { ...process.env, TURNOS_DB: database, PORT: "1" };
    const { status, stdout, stderr } = spawnSync(process.execPath, [path, ...args], {
      cwd: directory,
      env,
      encoding: "utf8",
      timeout: 30_000,
    });
    return { status, output: stdout + stderr };
  };
  const readPins = (): { role: string; id: string; pin: string }[] =>
    JSON.parse(readFileSync(join(directory, "private", "demo-pins.json"), "utf8"));

  const unseeded = run("server/main.ts");
  assert.equal(unseeded.status, 1);
  assert.match(unseeded.output, /npm run db:seed/);
  assert.equal(run("storage/pins-cli.ts", "demo").status, 1);

  assert.equal(run("storage/seed-cli.ts").status, 0);
  const demo = run("storage/pins-cli.ts", "demo");
  assert.equal(demo.status, 0, demo.output);
  const pins = readPins();
  assert.deepEqual(pins.map(({ role, id }) => `${role} ${id}`), ["employee E1", "employee E2", "employee E3"]);
  // The path may hold digits of its own.
  const printed = demo.output.replaceAll(directory, "");
  for (const { pin } of pins) assert.equal(printed.includes(pin), false);
  assert.match(run("storage/pins-cli.ts", "demo").output, /already has a PIN/);
  assert.deepEqual(readPins(), pins);

  // As the file was before supervisors existed.
  const pinsPath = join(directory, "private", "demo-pins.json");
  writeFileSync(pinsPath, JSON.stringify(pins.map(({ id, pin }) => ({ employeeId: id, name: "x", pin }))));
  assert.equal(run("storage/supervisors-cli.ts").status, 1);
  assert.equal(run("storage/supervisors-cli.ts", "  Sonia   Vega ").status, 0);
  assert.match(run("storage/supervisors-cli.ts", "sonia vega").output, /already exists/);
  const second = run("storage/pins-cli.ts", "demo");
  assert.match(second.output, /Created 1 PINs/);
  const all = readPins();
  assert.deepEqual(all.slice(0, 3).map(({ role, id, pin }) => [role, id, pin]), pins.map(({ id, pin }) => ["employee", id, pin]));
  assert.deepEqual([all[3].role, all[3].id, all[3].pin.length], ["supervisor", "SUP-001", 6]);
  assert.equal(second.output.replaceAll(directory, "").includes(all[3].pin), false);
  assert.equal(run("storage/pins-cli.ts", "reset", "SUP-001").status, 0);
  assert.notEqual(readPins()[3].pin, all[3].pin);

  const refused = run("storage/seed-cli.ts");
  assert.equal(refused.status, 1);
  assert.match(refused.output, /0 manual punches, 0 corrections, 4 PINs, 1 supervisors/);

  const before = openSqliteRepository(database);
  const [oldFirst, oldSecond] = [before.getPinHash(employee("E1")), before.getPinHash(employee("E2"))];
  before.close();
  assert.equal(run("storage/pins-cli.ts", "reset", "E9").status, 1);
  assert.equal(run("storage/pins-cli.ts", "reset", "E1").status, 0);
  const repository = openSqliteRepository(database);
  const [newFirst, newSecond] = [repository.getPinHash(employee("E1")), repository.getPinHash(employee("E2"))];
  repository.close();
  assert.notDeepEqual(newFirst, oldFirst);
  assert.deepEqual(newSecond, oldSecond);
  const replaced = readPins();
  assert.deepEqual(replaced.slice(1, 3).map(({ pin }) => pin), pins.slice(1).map(({ pin }) => pin));
  assert.ok(newFirst);
  assert.equal(await verifyPin(replaced[0].pin, newFirst), true);

  assert.equal(run("storage/seed-cli.ts", "--reset").status, 0);
});

/** A database as version 1 of the program left it, with something in every table. */
function createVersion1(): string {
  const path = join(makeDirectory(), "v1.db");
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;");
  db.exec(readFileSync(new URL("schema-v1.sql", import.meta.url), "utf8"));
  db.exec(`
    INSERT INTO sectors VALUES ('warehouse', 'Warehouse', 1);
    INSERT INTO employees VALUES ('E1', 'Ana', 'warehouse'), ('E2', 'Bruno', 'warehouse');
    INSERT INTO shifts VALUES ('morning', 'Morning', '06:00', '14:00', 10);
    INSERT INTO assignments VALUES
      ('A1', 'E1', 'morning', '2026-03-02', '2026-03-02T09:00:00.000Z', '2026-03-02T17:00:00.000Z');
    INSERT INTO time_entries VALUES
      ('T1', 'E1', 'OUT', '2026-03-02T17:00:00.000Z', 'test-clock'),
      ('MANUAL-000001', 'E1', 'IN', '${NOW}', 'manual');
    INSERT INTO superseded_entries VALUES ('T1', 'MANUAL-000001');
    INSERT INTO sign_in_attempts VALUES ('E2', 5, 301000);
  `);
  const insert = db.prepare("INSERT INTO credentials VALUES (?, ?, ?, ?, ?, ?)");
  for (const [{ id }, item] of employeeHashes) {
    insert.run(id, item.salt, item.hash, item.cost, item.blockSize, item.parallelization);
  }
  db.close();
  return path;
}

const V1_TABLES = [
  "sectors",
  "employees",
  "shifts",
  "assignments",
  "time_entries",
  "superseded_entries",
  "credentials",
  "sign_in_attempts",
];

function readTables(path: string) {
  const db = new DatabaseSync(path);
  try {
    return {
      version: db.prepare("PRAGMA user_version").get()?.user_version,
      objects: db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY type, name").all().map((row) => ({ ...row })),
      rows: V1_TABLES.map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map((row) => ({ ...row }))),
      broken: db.prepare("PRAGMA foreign_key_check").all().length,
    };
  } finally {
    db.close();
  }
}

test("a version 1 database is migrated and keeps everything", async (t) => {
  const path = createVersion1();
  const before = readTables(path);
  assert.equal(before.version, 1);
  assert.ok(before.rows.every((rows) => rows.length > 0));

  const repository = openSqliteRepository(path);
  assert.deepEqual(repository.getTimeEntries().map(({ id }) => id), ["MANUAL-000001"]);
  assert.deepEqual(repository.beginSignInAttempt(employee("E2"), 2000, LIMIT), { allowed: false, lockedUntil: 301_000 });
  const stored = repository.getPinHash(employee("E1"));
  assert.ok(stored);
  assert.equal(await verifyPin(PINS.E1, stored), true);
  assert.equal(repository.addSupervisor("Sonia Vega").id, "SUP-001");
  repository.close();

  const after = readTables(path);
  assert.deepEqual([after.version, after.broken], [2, 0]);
  assert.deepEqual(after.rows, before.rows);

  const fresh = openFile(t);
  fresh.repository.close();
  assert.deepEqual(after.objects, readTables(fresh.path).objects, "a migrated database has the schema of a new one");
  const again = openSqliteRepository(path);
  assert.equal(again.getSupervisors().length, 1);
  again.close();
});

test("a failed migration leaves version 1 as it was", () => {
  const path = createVersion1();
  const db = new DatabaseSync(path);
  // Collides with the last table that the migration creates.
  db.exec("CREATE TABLE supervisor_sign_in_attempts (id INTEGER)");
  db.close();
  const before = readTables(path);
  assert.throws(() => openSqliteRepository(path), /already exists/);
  assert.deepEqual(readTables(path), before);
});

test("a database from a newer program is refused", () => {
  const path = createVersion1();
  const db = new DatabaseSync(path);
  db.exec("PRAGMA user_version = 3");
  db.close();
  assert.throws(() => openSqliteRepository(path), /schema version 3.*needs 2/);
});

const correction: NewCorrection = {
  action: "REPLACE",
  targetEntryId: "T1",
  punch: { employeeId: "E1", type: "OUT", occurredAt: "2026-03-02T16:00:00.000Z" },
  assignmentId: "A1",
  employeeId: "E1",
  reason: "Wrong time",
  supervisorId: "SUP-001",
  simulatedAt: "2026-03-02T18:00:00.000Z",
  recordedAt: "2026-12-29T12:00:00.000Z",
  confirmedState: null,
};

test("a correction replaces its target in reads and keeps both entries", (t) => {
  const repository = openMemoryRepository(t);
  const saved = repository.addCorrection(correction, []);
  assert.deepEqual([saved.id, saved.targetEntry, saved.supervisorName], ["C-000001", dataset.timeEntries[0], "Sonia Vega"]);
  assert.deepEqual(saved.newEntry, { id: "CORR-000001", ...correction.punch, source: "correction" });
  assert.deepEqual(repository.getTimeEntries(), [saved.newEntry]);
  assert.deepEqual(repository.getCorrections(), [saved]);
  assert.equal(repository.getLatestRecordedInstant(), correction.simulatedAt);

  // A correcting entry can be corrected in turn, but each entry only once.
  assert.throws(() => repository.addCorrection(correction, []), /already corrected/);
  const second = repository.addCorrection({ ...correction, action: "VOID", targetEntryId: "CORR-000001", punch: null }, []);
  assert.equal(second.targetEntry?.source, "correction");
  assert.deepEqual(repository.getTimeEntries(), []);
});

test("a correction is rolled back whole", (t) => {
  const repository = openMemoryRepository(t);
  assert.throws(() => repository.addCorrection({ ...correction, supervisorId: "SUP-999" }, []), /FOREIGN KEY/);
  assert.throws(() => repository.addCorrection({ ...correction, reason: " no " }, []), /CHECK/);
  assert.throws(() => repository.addCorrection(correction, ["missing"]), /FOREIGN KEY/);
  assert.deepEqual(repository.getTimeEntries(), dataset.timeEntries);
  assert.deepEqual(repository.getCorrections(), []);
});

test("corrections are append-only and the database allows one per entry", (t) => {
  const { repository, raw } = openFile(t);
  t.after(() => repository.close());
  repository.addSupervisor("Sonia Vega");
  repository.addCorrection(correction, []);
  const values = "'E1', 'Some reason', 'SUP-001', '2026', '2026', NULL";
  for (const sql of [
    "UPDATE corrections SET reason = 'Something else'",
    "DELETE FROM corrections",
    `INSERT OR REPLACE INTO corrections VALUES ('C-000001', 'VOID', 'CORR-000001', NULL, 'A1', ${values})`,
    `INSERT OR REPLACE INTO corrections VALUES ('C-9', 'VOID', 'T1', NULL, 'A1', ${values})`,
    `INSERT INTO corrections VALUES ('C-9', 'VOID', 'T1', NULL, 'A1', ${values})`,
  ]) {
    assert.throws(() => raw.exec(sql), /append-only/, sql);
  }
  for (const start of [
    "'C-9', 'ADD', NULL, NULL, 'A1'",
    "'C-9', 'VOID', NULL, NULL, 'A1'",
    "'C-9', 'CONFIRM', NULL, NULL, 'A1'",
    "'C-9', 'ERASE', 'CORR-000001', NULL, 'A1'",
  ]) {
    assert.throws(() => raw.exec(`INSERT INTO corrections VALUES (${start}, ${values})`), /CHECK/, start);
  }
  raw.exec("DROP TRIGGER corrections_no_replace");
  assert.throws(
    () => raw.exec(`INSERT INTO corrections VALUES ('C-9', 'VOID', 'T1', NULL, 'A1', ${values})`),
    /UNIQUE/,
  );
});

test("employees and supervisors with the same id do not share PIN or lock", (t) => {
  const data = { ...dataset, employees: [...dataset.employees, { id: "SUP-001", name: "Dora", sectorId: "warehouse" }] };
  const repository = openMemoryRepository(t, data);
  assert.equal(repository.getPinHash(employee("SUP-001")), null);
  repository.savePinHashes([[employee("SUP-001"), employeeHashes[0][1]]]);
  assert.deepEqual(repository.getPinHash(supervisor("SUP-001"))?.hash, new Uint8Array(supervisorHashes[0][1].hash));
  for (let index = 0; index < 5; index++) repository.beginSignInAttempt(supervisor("SUP-001"), 0, LIMIT);
  assert.equal(repository.beginSignInAttempt(supervisor("SUP-001"), 1, LIMIT).allowed, false);
  assert.equal(repository.beginSignInAttempt(employee("SUP-001"), 1, LIMIT).allowed, true);
  assert.ok(SUPERVISOR_PINS["SUP-001"]);
});
