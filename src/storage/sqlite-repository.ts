import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Correction, TimeEntry } from "../domain/types.ts";
import type { PinHash } from "../security/pin.ts";
import type { Role } from "../security/roles.ts";
import type { NewPunch, Repository, SignInAttempt, StoredDataset, Supervisor } from "./repository.ts";
import { CORRECTION_SOURCE, MANUAL_SOURCE } from "../domain/types.ts";
import { AlreadyCorrectedError } from "./repository.ts";

/** Children before parents, so they can be dropped in this order. */
const TABLES = [
  "supervisor_sign_in_attempts",
  "supervisor_credentials",
  "corrections",
  "supervisors",
  "sign_in_attempts",
  "credentials",
  "superseded_entries",
  "time_entries",
  "assignments",
  "shifts",
  "employees",
  "sectors",
];

/** The insert trigger closes the gap left by INSERT OR REPLACE, which skips delete triggers. */
const appendOnly = (table: string, ...keys: string[]): string => `
  CREATE TRIGGER ${table}_no_update BEFORE UPDATE ON ${table}
  BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
  CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table}
  BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
  CREATE TRIGGER ${table}_no_replace BEFORE INSERT ON ${table}
  WHEN EXISTS (SELECT 1 FROM ${table} WHERE ${keys.map((key) => `${key} = NEW.${key}`).join(" OR ")})
  BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
`;

const VERSION_1 = `
  CREATE TABLE sectors (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    minimum_coverage INTEGER NOT NULL CHECK (minimum_coverage >= 0)
  ) STRICT;

  CREATE TABLE employees (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    sector_id TEXT NOT NULL REFERENCES sectors (id)
  ) STRICT;

  CREATE TABLE shifts (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    start_time TEXT NOT NULL,
    end_time TEXT NOT NULL,
    tolerance_minutes INTEGER NOT NULL CHECK (tolerance_minutes >= 0)
  ) STRICT;

  CREATE TABLE assignments (
    id TEXT PRIMARY KEY NOT NULL,
    employee_id TEXT NOT NULL REFERENCES employees (id),
    shift_id TEXT NOT NULL REFERENCES shifts (id),
    date TEXT NOT NULL,
    starts_at TEXT NOT NULL,
    ends_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE time_entries (
    id TEXT PRIMARY KEY NOT NULL,
    employee_id TEXT NOT NULL REFERENCES employees (id),
    type TEXT NOT NULL CHECK (type IN ('IN', 'OUT')),
    occurred_at TEXT NOT NULL,
    source TEXT NOT NULL
  ) STRICT;
  CREATE INDEX time_entries_by_source ON time_entries (source, occurred_at);
  ${appendOnly("time_entries", "id")}

  CREATE TABLE superseded_entries (
    entry_id TEXT PRIMARY KEY NOT NULL REFERENCES time_entries (id),
    superseded_by TEXT NOT NULL REFERENCES time_entries (id)
  ) STRICT;
  ${appendOnly("superseded_entries", "entry_id")}

  CREATE TABLE credentials (
    employee_id TEXT PRIMARY KEY NOT NULL REFERENCES employees (id),
    salt BLOB NOT NULL,
    hash BLOB NOT NULL,
    cost INTEGER NOT NULL,
    block_size INTEGER NOT NULL,
    parallelization INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE sign_in_attempts (
    employee_id TEXT PRIMARY KEY NOT NULL REFERENCES employees (id),
    failures INTEGER NOT NULL,
    locked_until INTEGER
  ) STRICT;
`;

/** Supervisors have tables of their own, so an id can never be taken for an employee's. */
const VERSION_2 = `
  CREATE TABLE supervisors (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE
  ) STRICT;

  CREATE TABLE corrections (
    id TEXT PRIMARY KEY NOT NULL,
    action TEXT NOT NULL,
    target_entry_id TEXT UNIQUE REFERENCES time_entries (id),
    new_entry_id TEXT UNIQUE REFERENCES time_entries (id),
    assignment_id TEXT REFERENCES assignments (id),
    employee_id TEXT NOT NULL REFERENCES employees (id),
    reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 5 AND 300),
    supervisor_id TEXT NOT NULL REFERENCES supervisors (id),
    simulated_at TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    confirmed_state TEXT,
    CHECK (
      CASE action
        WHEN 'ADD' THEN target_entry_id IS NULL AND new_entry_id IS NOT NULL AND assignment_id IS NOT NULL
        WHEN 'REPLACE' THEN target_entry_id IS NOT NULL AND new_entry_id IS NOT NULL AND assignment_id IS NOT NULL
        WHEN 'VOID' THEN target_entry_id IS NOT NULL AND new_entry_id IS NULL
        WHEN 'CONFIRM' THEN target_entry_id IS NULL AND new_entry_id IS NULL AND assignment_id IS NOT NULL
        ELSE 0
      END
    ),
    CHECK ((action = 'CONFIRM') = (confirmed_state IS NOT NULL))
  ) STRICT;
  ${appendOnly("corrections", "id", "target_entry_id", "new_entry_id")}

  CREATE TABLE supervisor_credentials (
    supervisor_id TEXT PRIMARY KEY NOT NULL REFERENCES supervisors (id),
    salt BLOB NOT NULL,
    hash BLOB NOT NULL,
    cost INTEGER NOT NULL,
    block_size INTEGER NOT NULL,
    parallelization INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE supervisor_sign_in_attempts (
    supervisor_id TEXT PRIMARY KEY NOT NULL REFERENCES supervisors (id),
    failures INTEGER NOT NULL,
    locked_until INTEGER
  ) STRICT;
`;

/** Each one takes the schema from its position in this list to the next version. Never edit a released one. */
const MIGRATIONS = [VERSION_1, VERSION_2];

export function openSqliteRepository(path: string, { create = false } = {}): Repository {
  if (create) mkdirSync(dirname(path), { recursive: true });
  else if (!existsSync(path)) throw new Error(`Database ${path} does not exist. Run "npm run db:seed" first.`);

  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;");
    ensureSchema(db, path);
    return createRepository(db);
  } catch (error) {
    db.close();
    throw error;
  }
}

function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Some failures make SQLite roll back by itself; the first error is the one that matters.
    }
    throw error;
  }
}

function ensureSchema(db: DatabaseSync, path: string): void {
  transaction(db, () => {
    const { user_version: version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
    if (version === MIGRATIONS.length) return;
    const { count } = db.prepare("SELECT COUNT(*) AS count FROM sqlite_schema").get() as { count: number };
    if (version > MIGRATIONS.length || (version === 0 && count > 0)) {
      throw new Error(`Database ${path} has schema version ${version}, but this program needs ${MIGRATIONS.length}`);
    }
    migrate(db, version);
  });
}

/** Must run inside a transaction. */
function migrate(db: DatabaseSync, from: number): void {
  for (const migration of MIGRATIONS.slice(from)) db.exec(migration);
  db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
}

type AccessStatements = ReturnType<typeof prepareAccess>;

/** Names come from this file, never from input. */
function prepareAccess(db: DatabaseSync, credentials: string, attempts: string, key: string) {
  return {
    credential: db.prepare(
      `SELECT salt, hash, cost, block_size AS blockSize, parallelization FROM ${credentials} WHERE ${key} = ?`,
    ),
    saveCredential: db.prepare(
      `INSERT INTO ${credentials} (${key}, salt, hash, cost, block_size, parallelization)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (${key}) DO UPDATE SET
         salt = excluded.salt, hash = excluded.hash, cost = excluded.cost,
         block_size = excluded.block_size, parallelization = excluded.parallelization`,
    ),
    attempts: db.prepare(`SELECT failures, locked_until AS lockedUntil FROM ${attempts} WHERE ${key} = ?`),
    saveAttempts: db.prepare(
      `INSERT INTO ${attempts} (${key}, failures, locked_until) VALUES (?, ?, ?)
       ON CONFLICT (${key}) DO UPDATE SET failures = excluded.failures, locked_until = excluded.locked_until`,
    ),
    clearAttempts: db.prepare(`DELETE FROM ${attempts} WHERE ${key} = ?`),
  };
}

function createRepository(db: DatabaseSync): Repository {
  const statements = {
    sectors: db.prepare("SELECT id, name, minimum_coverage AS minimumCoverage FROM sectors ORDER BY rowid"),
    employees: db.prepare("SELECT id, name, sector_id AS sectorId FROM employees ORDER BY rowid"),
    shifts: db.prepare(
      `SELECT id, name, start_time AS startTime, end_time AS endTime, tolerance_minutes AS toleranceMinutes
       FROM shifts ORDER BY rowid`,
    ),
    assignments: db.prepare(
      `SELECT id, employee_id AS employeeId, shift_id AS shiftId, date, starts_at AS startsAt, ends_at AS endsAt
       FROM assignments ORDER BY rowid`,
    ),
    timeEntries: db.prepare(
      `SELECT id, employee_id AS employeeId, type, occurred_at AS occurredAt, source
       FROM time_entries
       WHERE NOT EXISTS (SELECT 1 FROM superseded_entries WHERE entry_id = time_entries.id)
         AND NOT EXISTS (SELECT 1 FROM corrections WHERE target_entry_id = time_entries.id)
       ORDER BY rowid`,
    ),
    insertEntry: db.prepare(
      "INSERT INTO time_entries (id, employee_id, type, occurred_at, source) VALUES (?, ?, ?, ?, ?)",
    ),
    supersede: db.prepare("INSERT INTO superseded_entries (entry_id, superseded_by) VALUES (?, ?)"),
    entryCount: db.prepare("SELECT COUNT(*) AS count FROM time_entries WHERE source = ?"),
    corrections: db.prepare(
      `SELECT c.id, c.action, c.assignment_id AS assignmentId, c.employee_id AS employeeId, c.reason,
         s.name AS supervisorName, c.simulated_at AS simulatedAt, c.recorded_at AS recordedAt,
         c.confirmed_state AS confirmedState,
         t.id AS targetId, t.type AS targetType, t.occurred_at AS targetAt, t.source AS targetSource,
         n.id AS newId, n.type AS newType, n.occurred_at AS newAt, n.source AS newSource
       FROM corrections c
       JOIN supervisors s ON s.id = c.supervisor_id
       LEFT JOIN time_entries t ON t.id = c.target_entry_id
       LEFT JOIN time_entries n ON n.id = c.new_entry_id
       ORDER BY c.rowid`,
    ),
    correctionCount: db.prepare("SELECT COUNT(*) AS count FROM corrections"),
    correctionOf: db.prepare("SELECT 1 FROM corrections WHERE target_entry_id = ?"),
    insertCorrection: db.prepare(
      `INSERT INTO corrections (id, action, target_entry_id, new_entry_id, assignment_id, employee_id,
         reason, supervisor_id, simulated_at, recorded_at, confirmed_state)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    latestInstant: db.prepare(
      `SELECT MAX(instant) AS latest FROM (
         SELECT MAX(occurred_at) AS instant FROM time_entries WHERE source = ?
         UNION ALL SELECT MAX(simulated_at) FROM corrections
       )`,
    ),
    supervisors: db.prepare("SELECT id, name FROM supervisors ORDER BY name, id"),
    insertSupervisor: db.prepare("INSERT INTO supervisors (id, name) VALUES (?, ?)"),
    pinCount: db.prepare(
      "SELECT (SELECT COUNT(*) FROM credentials) + (SELECT COUNT(*) FROM supervisor_credentials) AS count",
    ),
  };
  const access: Record<Role, AccessStatements> = {
    employee: prepareAccess(db, "credentials", "sign_in_attempts", "employee_id"),
    supervisor: prepareAccess(db, "supervisor_credentials", "supervisor_sign_in_attempts", "supervisor_id"),
  };

  // Rows come without a prototype; copying them gives ordinary objects.
  const all = <T>(statement: { all: () => unknown[] }): T[] =>
    statement.all().map((row) => ({ ...(row as object) }) as T);

  const countOf = (statement: { get: (...values: string[]) => unknown }, ...values: string[]): number =>
    (statement.get(...values) as { count: number }).count;
  /** Records are never deleted, so their count always gives a free number. */
  const nextId = (prefix: string, count: number, digits = 6): string =>
    `${prefix}-${String(count + 1).padStart(digits, "0")}`;

  const insertPunch = (id: string, source: string, { employeeId, type, occurredAt }: NewPunch): TimeEntry => {
    statements.insertEntry.run(id, employeeId, type, occurredAt, source);
    return { id, employeeId, type, occurredAt, source };
  };
  const getCorrections = (): Correction[] =>
    all<Record<string, string | null>>(statements.corrections).map((row) => {
      const entryOf = (prefix: "target" | "new"): TimeEntry | null =>
        row[`${prefix}Id`] === null
          ? null
          : ({
              id: row[`${prefix}Id`],
              employeeId: row.employeeId,
              type: row[`${prefix}Type`],
              occurredAt: row[`${prefix}At`],
              source: row[`${prefix}Source`],
            } as TimeEntry);
      const { id, action, assignmentId, employeeId, reason, supervisorName } = row;
      const { simulatedAt, recordedAt, confirmedState } = row;
      return {
        id,
        action,
        targetEntry: entryOf("target"),
        newEntry: entryOf("new"),
        assignmentId,
        employeeId,
        reason,
        supervisorName,
        simulatedAt,
        recordedAt,
        confirmedState,
      } as Correction;
    });

  return {
    getPlan: () => ({
      sectors: all(statements.sectors),
      employees: all(statements.employees),
      shifts: all(statements.shifts),
      assignments: all(statements.assignments),
    }),

    getTimeEntries: () => all(statements.timeEntries),

    addManualEntry: (punch, supersededIds) =>
      transaction(db, () => {
        const id = nextId("MANUAL", countOf(statements.entryCount, MANUAL_SOURCE));
        const entry = insertPunch(id, MANUAL_SOURCE, punch);
        for (const supersededId of supersededIds) statements.supersede.run(supersededId, id);
        return entry;
      }),

    getCorrections,

    addCorrection: ({ targetEntryId, punch, supervisorId, ...correction }, supersededIds) =>
      transaction(db, () => {
        if (targetEntryId !== null && statements.correctionOf.get(targetEntryId)) {
          throw new AlreadyCorrectedError(`Entry ${targetEntryId} was already corrected`);
        }
        const entry =
          punch && insertPunch(nextId("CORR", countOf(statements.entryCount, CORRECTION_SOURCE)), CORRECTION_SOURCE, punch);
        const id = nextId("C", countOf(statements.correctionCount));
        statements.insertCorrection.run(
          id,
          correction.action,
          targetEntryId,
          entry?.id ?? null,
          correction.assignmentId,
          correction.employeeId,
          correction.reason,
          supervisorId,
          correction.simulatedAt,
          correction.recordedAt,
          correction.confirmedState,
        );
        for (const supersededId of entry ? supersededIds : []) statements.supersede.run(supersededId, entry!.id);
        return getCorrections().find((item) => item.id === id)!;
      }),

    getLatestRecordedInstant: () => (statements.latestInstant.get(MANUAL_SOURCE) as { latest: string | null }).latest,

    getSupervisors: () => all<Supervisor>(statements.supervisors),

    addSupervisor: (name) =>
      transaction(db, () => {
        const existing = all<Supervisor>(statements.supervisors);
        if (existing.some((item) => item.name.toLowerCase() === name.toLowerCase())) {
          throw new Error(`A supervisor named "${name}" already exists`);
        }
        const supervisor = { id: nextId("SUP", existing.length, 3), name };
        statements.insertSupervisor.run(supervisor.id, supervisor.name);
        return supervisor;
      }),

    getPinHash: ({ role, id }) => {
      const row = access[role].credential.get(id);
      return row ? ({ ...row } as PinHash) : null;
    },

    savePinHashes: (hashes) =>
      transaction(db, () => {
        for (const [{ role, id }, { salt, hash, cost, blockSize, parallelization }] of hashes) {
          access[role].saveCredential.run(id, salt, hash, cost, blockSize, parallelization);
          access[role].clearAttempts.run(id);
        }
      }),

    beginSignInAttempt: ({ role, id }, now, { maxFailures, lockMs }) =>
      transaction(db, (): SignInAttempt => {
        const previous = access[role].attempts.get(id) as
          | { failures: number; lockedUntil: number | null }
          | undefined;
        const previousLock = previous?.lockedUntil ?? null;
        if (previousLock !== null && previousLock > now) return { allowed: false, lockedUntil: previousLock };

        const failures = (previousLock === null ? (previous?.failures ?? 0) : 0) + 1;
        const lockedUntil = failures >= maxFailures ? now + lockMs : null;
        access[role].saveAttempts.run(id, failures, lockedUntil);
        return { allowed: true, lockedUntil };
      }),

    clearSignInAttempts: ({ role, id }) => {
      access[role].clearAttempts.run(id);
    },

    replaceDataset: (dataset, { discardRecords = false } = {}) =>
      transaction(db, () => {
        const lost = [
          [countOf(statements.entryCount, MANUAL_SOURCE), "manual punches"],
          [countOf(statements.correctionCount), "corrections"],
          [countOf(statements.pinCount), "PINs"],
          [all(statements.supervisors).length, "supervisors"],
        ] as const;
        if (!discardRecords && lost.some(([count]) => count > 0)) {
          throw new Error(
            `The database holds ${lost.map(([count, name]) => `${count} ${name}`).join(", ")}, which would be lost. ` +
              'Nothing was changed. To discard them, run "npm run db:seed -- --reset".',
          );
        }
        // Dropping a table does not fire the append-only triggers, and rolls back like any other change.
        for (const table of TABLES) db.exec(`DROP TABLE ${table}`);
        migrate(db, 0);
        insertDataset(db, dataset);
      }),

    close: () => db.close(),
  };
}

function insertDataset(db: DatabaseSync, dataset: StoredDataset): void {
  const sector = db.prepare("INSERT INTO sectors (id, name, minimum_coverage) VALUES (?, ?, ?)");
  for (const item of dataset.sectors) sector.run(item.id, item.name, item.minimumCoverage);

  const employee = db.prepare("INSERT INTO employees (id, name, sector_id) VALUES (?, ?, ?)");
  for (const item of dataset.employees) employee.run(item.id, item.name, item.sectorId);

  const shift = db.prepare(
    "INSERT INTO shifts (id, name, start_time, end_time, tolerance_minutes) VALUES (?, ?, ?, ?, ?)",
  );
  for (const item of dataset.shifts) {
    shift.run(item.id, item.name, item.startTime, item.endTime, item.toleranceMinutes);
  }

  const assignment = db.prepare(
    "INSERT INTO assignments (id, employee_id, shift_id, date, starts_at, ends_at) VALUES (?, ?, ?, ?, ?, ?)",
  );
  for (const item of dataset.assignments) {
    assignment.run(item.id, item.employeeId, item.shiftId, item.date, item.startsAt, item.endsAt);
  }

  const entry = db.prepare(
    "INSERT INTO time_entries (id, employee_id, type, occurred_at, source) VALUES (?, ?, ?, ?, ?)",
  );
  for (const item of dataset.timeEntries) {
    entry.run(item.id, item.employeeId, item.type, item.occurredAt, item.source);
  }
}
